#!/usr/bin/env bash
# gates-e2e.sh — disposable PostgreSQL for gates.sh `e2e` / `witness` modes (MinePanel adapter).
# usage: GATES_OWNER=<owner> GATES_STATE_FILE=<path> bash scripts/gates-e2e.sh <port> start|stop
# Image: one immutable postgres:16-alpine digest (same identity used by probe and launch); ambient
# GATES_PG_IMAGE is rejected; GATES_PG_IMAGE_PIN (set by the harness from the reviewed recipe) must
# match this script's pinned ref, and the local image ID must equal the pinned digest.
# Ownership: acquisition (`docker create`) is separate from startup (`docker start`). The returned
# container ID and a unique allocation token are persisted in GATES_STATE_FILE BEFORE start; the
# launched container's .Image is attested against the verified local image ID. Teardown inspects the
# persisted ID first, verifies owner+token labels, and removes only that ID (a renamed container is
# still removed by ID); an unverified receipt is kept. Partial creation/start failure recovers only a
# container carrying our own owner label; foreign same-name containers are never touched.
# Readiness: host-side psql (or psql from the pinned image on the host network namespace) runs a
# bounded `SELECT 1` through the assigned URL on 127.0.0.1:<port>, not a container-local probe;
# every probe and the whole readiness phase have real wall-clock deadlines.
set -uo pipefail
PORT="${1:?port}"
ACTION="${2:?start|stop}"
OWNER="${GATES_OWNER:?explicit GATES_OWNER required}"
STATE="${GATES_STATE_FILE:-}"
IMAGE="postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93"
IMAGE_DIGEST="${IMAGE##*@}"
READY_BUDGET="${GATES_PG_READY_TIMEOUT:-30}"
PROBE_TIMEOUT="${GATES_PG_PROBE_TIMEOUT:-5}"
URL="${TEST_DATABASE_URL:-postgresql://postgres@127.0.0.1:${PORT}/postgres}"
case "$OWNER" in
  *[!A-Za-z0-9_.-]*) echo "PG_INVALID_OWNER owner=$OWNER"; exit 2 ;;
esac
case "$PORT" in
  ''|*[!0-9]*) echo "PG_INVALID_PORT port=$PORT"; exit 2 ;;
esac
case "$READY_BUDGET$PROBE_TIMEOUT" in
  ''|*[!0-9]*) echo "PG_INVALID_TIMEOUT"; exit 2 ;;
esac
if [ -n "${GATES_PG_IMAGE:-}" ]; then
  echo "PG_IMAGE_OVERRIDE_REJECTED image=$GATES_PG_IMAGE"; exit 2
fi
if [ -n "${GATES_PG_IMAGE_PIN:-}" ] && [ "$GATES_PG_IMAGE_PIN" != "$IMAGE" ]; then
  echo "PG_IMAGE_PIN_MISMATCH pin=$GATES_PG_IMAGE_PIN script=$IMAGE"; exit 2
fi
NAME="gates-pg-${OWNER}"
TOKEN="alloc-${OWNER}-$$-$(date +%s%N)"

state_write() {
  [ -n "$STATE" ] || return 1
  local tmp="${STATE}.tmp.$$"
  printf '{"owner":"%s","name":"%s","container_id":"%s","alloc_token":"%s","image":"%s","image_id":"%s","launch_image_id":"%s","port":"%s"}\n' \
    "$OWNER" "$NAME" "$1" "$2" "$IMAGE" "$3" "$4" "$PORT" > "$tmp" || return 1
  mv -f "$tmp" "$STATE" || return 1
}

state_get() {
  [ -n "$STATE" ] && [ -f "$STATE" ] || return 1
  sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p" "$STATE" | head -n1
}

inspect_container() {
  local out rc low
  out="$(docker inspect --format '{{.Id}} {{index .Config.Labels "gates.owner"}}' "$NAME" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    printf 'FOUND %s\n' "$out"
    return 0
  fi
  low="${out,,}"
  case "$low" in
    *"no such object"*|*"no such container"*) printf 'ABSENT\n'; return 0 ;;
    *) printf 'ERROR %s\n' "$out"; return 1 ;;
  esac
}

inspect_id() {
  local out rc
  out="$(docker inspect --format '{{.Id}} {{index .Config.Labels "gates.owner"}} {{index .Config.Labels "gates.alloc_token"}}' "$1" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$out"
    return 0
  fi
  case "${out,,}" in
    *"no such object"*|*"no such container"*) return 3 ;;
    *) return 2 ;;
  esac
}

remove_id() {
  local id="$1" still
  if ! docker rm -f "$id" >/dev/null 2>&1; then
    if still="$(docker inspect --format '{{.Id}}' "$id" 2>&1)"; then
      echo "PG_STOP_FAILED id=$id"; return 1
    fi
    case "${still,,}" in
      *"no such"*) : ;;
      *) echo "PG_STOP_FAILED id=$id"; return 1 ;;
    esac
  fi
  if still="$(docker inspect --format '{{.Id}}' "$id" 2>&1)"; then
    echo "PG_LEFTOVER id=$id"; return 1
  fi
  case "${still,,}" in
    *"no such"*) return 0 ;;
    *) echo "PG_TEARDOWN_UNVERIFIED id=$id"; return 1 ;;
  esac
}

sql_probe() {
  local tlim="$1"
  if command -v psql >/dev/null 2>&1; then
    timeout -k 2 "$tlim" psql "$URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'
    return $?
  fi
  timeout -k 2 "$tlim" docker run --rm --pull=never --network=host \
    --label "gates.probe_owner=$OWNER" --entrypoint psql "$IMAGE" \
    "$URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'
}

case "$ACTION" in
  start)
    state="$(inspect_container)" || { echo "PG_INSPECT_FAILED name=$NAME"; exit 70; }
    case "$state" in
      ABSENT*) ;;
      *) echo "PG_COLLISION name=$NAME"; exit 3 ;;
    esac
    [ -n "$STATE" ] || { echo "PG_STATE_PATH_MISSING name=$NAME"; exit 1; }
    image_id="$(docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null)" || {
      echo "PG_IMAGE_ABSENT image=$IMAGE"; exit 2
    }
    if [ "$image_id" != "sha256:${IMAGE_DIGEST#sha256:}" ]; then
      echo "PG_IMAGE_IDENTITY_MISMATCH image=$IMAGE image_id=$image_id"; exit 2
    fi
    id=""
    if ! id="$(docker create --pull=never --label "gates.owner=$OWNER" --label "gates.alloc_token=$TOKEN" \
      --name "$NAME" --tmpfs /var/lib/postgresql/data:rw,size=128m \
      -e POSTGRES_HOST_AUTH_METHOD=trust -p "127.0.0.1:${PORT}:5432" "$IMAGE" 2>/dev/null)" || [ -z "$id" ]; then
      state="$(inspect_container)" || { echo "PG_ALLOC_UNKNOWN name=$NAME"; exit 70; }
      case "$state" in
        ABSENT*) echo "PG_START_FAILED port=$PORT name=$NAME"; exit 1 ;;
        "FOUND "*)
          rest="${state#FOUND }"; flabel="${rest#* }"; fid="${rest%% *}"
          if [ "$flabel" = "$OWNER" ]; then
            remove_id "$fid" || { echo "PG_ALLOC_UNVERIFIED name=$NAME id=$fid"; exit 70; }
            echo "PG_START_FAILED_RECOVERED port=$PORT name=$NAME id=$fid"; exit 1
          fi
          echo "PG_COLLISION name=$NAME id=$fid owner=$flabel"; exit 3 ;;
        *) echo "PG_ALLOC_UNKNOWN name=$NAME"; exit 70 ;;
      esac
    fi
    if ! state_write "$id" "$TOKEN" "$image_id" ""; then
      remove_id "$id" >/dev/null 2>&1 || true
      echo "PG_STATE_WRITE_FAILED name=$NAME id=$id"; exit 1
    fi
    if ! docker start "$id" >/dev/null 2>&1; then
      remove_id "$id" >/dev/null 2>&1 && rm -f "$STATE" 2>/dev/null || true
      echo "PG_START_FAILED port=$PORT name=$NAME id=$id"; exit 1
    fi
    launch_image="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null)" || {
      remove_id "$id" >/dev/null 2>&1 || true
      rm -f "$STATE" 2>/dev/null || true
      echo "PG_INSPECT_FAILED name=$NAME id=$id"; exit 70
    }
    if [ "$launch_image" != "$image_id" ]; then
      remove_id "$id" >/dev/null 2>&1 || true
      rm -f "$STATE" 2>/dev/null || true
      echo "PG_IMAGE_MISMATCH expected=$image_id launched=$launch_image id=$id"; exit 1
    fi
    state_write "$id" "$TOKEN" "$image_id" "$launch_image" || {
      remove_id "$id" >/dev/null 2>&1 || true
      echo "PG_STATE_WRITE_FAILED name=$NAME id=$id"; exit 1
    }
    ready=0
    deadline=$((SECONDS + READY_BUDGET))
    while [ "$SECONDS" -lt "$deadline" ]; do
      if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
        exec 3>&- 3<&- 2>/dev/null || true
        remaining=$((deadline - SECONDS))
        [ "$remaining" -gt 0 ] || break
        plim="$PROBE_TIMEOUT"
        [ "$remaining" -lt "$plim" ] && plim="$remaining"
        if sql_probe "$plim"; then
          ready=1
          break
        fi
      fi
      sleep 0.5
    done
    if [ "$ready" -ne 1 ]; then
      remove_id "$id" >/dev/null 2>&1 && rm -f "$STATE" 2>/dev/null || true
      stale="$(docker ps -aq --filter "label=gates.probe_owner=$OWNER" 2>/dev/null || true)"
      for cid in $stale; do docker rm -f "$cid" >/dev/null 2>&1 || true; done
      echo "PG_NOT_READY port=$PORT name=$NAME id=$id elapsed=$SECONDS"; exit 1
    fi
    echo "PG_READY port=$PORT name=$NAME image=$IMAGE image_id=$image_id launch_image_id=$launch_image id=$id token=$TOKEN owner=$OWNER"
    exit 0
    ;;
  stop)
    persisted="$(state_get container_id || true)"
    powner="$(state_get owner || true)"
    ptoken="$(state_get alloc_token || true)"
    if [ -n "$persisted" ] && [ -n "$STATE" ] && [ -f "$STATE" ]; then
      if [ "$powner" != "$OWNER" ]; then
        echo "PG_STATE_OWNER_MISMATCH persisted=$powner owner=$OWNER"; exit 1
      fi
      info="$(inspect_id "$persisted")"
      irc=$?
      if [ "$irc" -eq 0 ]; then
        fid="${info%% *}"; rest="${info#* }"; fowner="${rest%% *}"; ftoken="${rest#* }"
        if [ "$fid" != "$persisted" ]; then
          echo "PG_ID_MISMATCH found=$fid persisted=$persisted"; exit 1
        fi
        if [ "$fowner" != "$OWNER" ]; then
          echo "PG_FOREIGN_CONTAINER id=$fid owner=$fowner"; exit 1
        fi
        if [ -z "$ptoken" ] || [ "$ftoken" != "$ptoken" ]; then
          echo "PG_TOKEN_MISMATCH id=$fid token=$ftoken persisted=$ptoken"; exit 1
        fi
        remove_id "$fid" || exit 1
        rm -f "$STATE" 2>/dev/null || true
        echo "PG_STOPPED name=$NAME id=$fid owner=$OWNER token=$ptoken"
        exit 0
      fi
      if [ "$irc" -eq 3 ]; then
        state="$(inspect_container)" || { echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; }
        case "$state" in
          ABSENT*)
            rm -f "$STATE" 2>/dev/null || true
            echo "PG_STOPPED name=$NAME id=$persisted owner=$OWNER (already absent)"
            exit 0 ;;
          "FOUND "*)
            rest="${state#FOUND }"; found_id="${rest%% *}"
            echo "PG_ID_MISMATCH name=$NAME found=$found_id persisted=$persisted"
            exit 1 ;;
          *) echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70 ;;
        esac
      fi
      echo "PG_TEARDOWN_UNVERIFIED id=$persisted"; exit 70
    fi
    state="$(inspect_container)" || { echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; }
    case "$state" in
      ABSENT*)
        echo "PG_STOPPED name=$NAME owner=$OWNER state=no_acquisition"; exit 0 ;;
      "FOUND "*)
        rest="${state#FOUND }"; found_id="${rest%% *}"
        echo "PG_STATE_MISSING name=$NAME id=$found_id"; exit 1 ;;
      *) echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70 ;;
    esac
    ;;
  *)
    echo "usage: $0 <port> start|stop"
    exit 2
    ;;
esac
