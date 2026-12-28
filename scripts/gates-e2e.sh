#!/usr/bin/env bash
# gates-e2e.sh — disposable PostgreSQL for gates.sh `e2e` / `witness` modes (MinePanel adapter).
# usage: GATES_OWNER=<owner> GATES_STATE_FILE=<path> bash scripts/gates-e2e.sh <port> start|stop
# Image: pinned immutable postgres:16-alpine digest (same identity used by probe and launch);
# ambient GATES_PG_IMAGE is rejected. Data dir is disposable tmpfs (no anonymous volume left behind).
# Ownership: the container ID returned by `docker run` is persisted in GATES_STATE_FILE before
# readiness; stop removes only that persisted ID. Any name collision (same or foreign owner) is
# never removed. Hard-kill recovery: rerun stop with the same GATES_OWNER and state file.
# Readiness: host-side psql (or psql from the pinned image on the host network namespace) runs a
# bounded `SELECT 1` through the assigned URL on 127.0.0.1:<port>, not a container-local probe.
set -uo pipefail
PORT="${1:?port}"
ACTION="${2:?start|stop}"
OWNER="${GATES_OWNER:?explicit GATES_OWNER required}"
STATE="${GATES_STATE_FILE:-}"
IMAGE="postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93"
URL="${TEST_DATABASE_URL:-postgresql://postgres@127.0.0.1:${PORT}/postgres}"
case "$OWNER" in
  *[!A-Za-z0-9_.-]*) echo "PG_INVALID_OWNER owner=$OWNER"; exit 2 ;;
esac
case "$PORT" in
  ''|*[!0-9]*) echo "PG_INVALID_PORT port=$PORT"; exit 2 ;;
esac
if [ -n "${GATES_PG_IMAGE:-}" ]; then
  echo "PG_IMAGE_OVERRIDE_REJECTED image=$GATES_PG_IMAGE"; exit 2
fi
NAME="gates-pg-${OWNER}"

state_write() {
  [ -n "$STATE" ] || return 1
  local tmp="${STATE}.tmp.$$"
  printf '{"owner":"%s","name":"%s","container_id":"%s","image":"%s","port":"%s"}\n' \
    "$OWNER" "$NAME" "$1" "$IMAGE" "$PORT" > "$tmp" || return 1
  mv -f "$tmp" "$STATE" || return 1
}

state_read_id() {
  [ -n "$STATE" ] && [ -f "$STATE" ] || return 1
  sed -n 's/.*"container_id":"\([0-9a-f]\{64\}\)".*/\1/p' "$STATE" | head -n1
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
  if command -v psql >/dev/null 2>&1; then
    psql "$URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'
    return $?
  fi
  docker run --rm --pull=never --network=host --entrypoint psql "$IMAGE" \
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
    id="$(docker run -d --pull=never --label "gates.owner=$OWNER" --name "$NAME" \
      --tmpfs /var/lib/postgresql/data:rw,size=128m \
      -e POSTGRES_HOST_AUTH_METHOD=trust -p "127.0.0.1:${PORT}:5432" "$IMAGE" 2>/dev/null)" || {
      echo "PG_START_FAILED port=$PORT name=$NAME"; exit 1
    }
    if ! state_write "$id"; then
      docker rm -f "$id" >/dev/null 2>&1 || true
      echo "PG_STATE_WRITE_FAILED name=$NAME id=$id"; exit 1
    fi
    ready=0
    for _ in $(seq 1 60); do
      if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
        exec 3>&- 3<&- 2>/dev/null || true
        if sql_probe; then
          ready=1
          break
        fi
      fi
      sleep 0.5
    done
    if [ "$ready" -ne 1 ]; then
      remove_id "$id" >/dev/null 2>&1 || true
      echo "PG_NOT_READY port=$PORT name=$NAME id=$id"; exit 1
    fi
    echo "PG_READY port=$PORT name=$NAME image=$IMAGE image_id=$image_id id=$id owner=$OWNER"
    exit 0
    ;;
  stop)
    state="$(inspect_container)" || { echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; }
    case "$state" in
      ABSENT*)
        rm -f "$STATE" 2>/dev/null || true
        echo "PG_STOPPED name=$NAME owner=$OWNER"; exit 0 ;;
      "FOUND "*)
        rest="${state#FOUND }"
        label="${rest#* }"
        found_id="${rest%% *}"
        persisted="$(state_read_id || true)"
        if [ -z "$persisted" ]; then
          echo "PG_STATE_MISSING name=$NAME id=$found_id"; exit 1
        fi
        if [ "$persisted" != "$found_id" ]; then
          echo "PG_ID_MISMATCH name=$NAME found=$found_id persisted=$persisted"; exit 1
        fi
        if [ "$label" != "$OWNER" ]; then
          echo "PG_FOREIGN_CONTAINER name=$NAME owner=$label id=$found_id"; exit 1
        fi
        remove_id "$found_id" || exit 1
        rm -f "$STATE" 2>/dev/null || true
        echo "PG_STOPPED name=$NAME id=$found_id owner=$OWNER"; exit 0 ;;
      *) echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70 ;;
    esac
    ;;
  *)
    echo "usage: $0 <port> start|stop"
    exit 2
    ;;
esac
