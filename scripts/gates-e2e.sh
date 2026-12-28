#!/usr/bin/env bash
# gates-e2e.sh — disposable PostgreSQL for gates.sh `e2e` / `witness` modes (MinePanel adapter).
# usage: GATES_OWNER=<owner> GATES_STATE_FILE=<path> bash scripts/gates-e2e.sh <port> start|stop
# Image: one immutable postgres:16-alpine digest (same identity used by probe and launch); ambient
# GATES_PG_IMAGE is rejected; GATES_PG_IMAGE_PIN (set by the harness from the reviewed recipe) must
# match this script's pinned ref, and the local image ID must equal the pinned digest.
# Ownership: a unique allocation token is DURABLY reserved in GATES_STATE_FILE before `docker create`.
# Every mutation is reconciled only against containers matching BOTH gates.owner and gates.alloc_token
# (or the probe-specific gates.probe_of token), never by name or owner alone, so a same-owner racer
# cannot remove another allocation. The exact full container ID is persisted before start; the
# launched container's .Image is attested against the verified local image ID. Pending and bound
# receipts are retained until scoped absence is verified; unverifiable state is refused without
# deleting anything. Teardown inspects the persisted ID first (a renamed container is still removed
# by ID), verifies owner+token labels, and keeps any unverified receipt for a later retry.
# Deadlines: readiness budget, probe timeout, Docker timeout and cleanup budget must be positive
# integers within caps; one monotonic sub-second deadline covers TCP connect, SQL and the mandatory
# exact-output check together, and readiness is refused if it completes after that deadline; every
# Docker client call has a wall-clock deadline; cleanup (probe teardown, scoped removal) runs under an
# explicit separate cleanup budget; each fallback probe carries a unique name/token and is reconciled
# on every exit path with a mandatory successful final Docker query.
set -uo pipefail
PORT="${1:?port}"
ACTION="${2:?start|stop}"
OWNER="${GATES_OWNER:?explicit GATES_OWNER required}"
STATE="${GATES_STATE_FILE:-}"
IMAGE="postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93"
IMAGE_DIGEST="${IMAGE##*@}"
READY_BUDGET_RAW="${GATES_PG_READY_TIMEOUT:-30}"
PROBE_TIMEOUT_RAW="${GATES_PG_PROBE_TIMEOUT:-5}"
DOCKER_TIMEOUT="${GATES_PG_DOCKER_TIMEOUT:-20}"
CLEANUP_BUDGET_RAW="${GATES_PG_CLEANUP_TIMEOUT:-15}"
URL="${TEST_DATABASE_URL:-postgresql://postgres@127.0.0.1:${PORT}/postgres}"
case "$OWNER" in
  *[!A-Za-z0-9_.-]*) echo "PG_INVALID_OWNER owner=$OWNER"; exit 2 ;;
esac
case "$PORT" in
  ''|*[!0-9]*) echo "PG_INVALID_PORT port=$PORT"; exit 2 ;;
esac
for spec in "ready:$READY_BUDGET_RAW:300" "probe:$PROBE_TIMEOUT_RAW:60" "docker:$DOCKER_TIMEOUT:120" "cleanup:$CLEANUP_BUDGET_RAW:300"; do
  name="${spec%%:*}"; rest="${spec#*:}"; val="${rest%%:*}"; cap="${rest#*:}"
  case "$val" in
    ''|*[!0-9]*) echo "PG_INVALID_TIMEOUT field=$name value=$val"; exit 2 ;;
  esac
  num=$((10#$val))
  if [ "$num" -lt 1 ] || [ "$num" -gt "$cap" ]; then
    echo "PG_INVALID_TIMEOUT field=$name value=$num cap=$cap"; exit 2
  fi
  case "$name" in
    ready) READY_BUDGET="$num" ;;
    probe) PROBE_TIMEOUT="$num" ;;
    docker) DOCKER_TIMEOUT="$num" ;;
    cleanup) CLEANUP_BUDGET="$num" ;;
  esac
done
if [ -n "${GATES_PG_IMAGE:-}" ]; then
  echo "PG_IMAGE_OVERRIDE_REJECTED image=$GATES_PG_IMAGE"; exit 2
fi
if [ -n "${GATES_PG_IMAGE_PIN:-}" ] && [ "$GATES_PG_IMAGE_PIN" != "$IMAGE" ]; then
  echo "PG_IMAGE_PIN_MISMATCH pin=$GATES_PG_IMAGE_PIN script=$IMAGE"; exit 2
fi
NAME="gates-pg-${OWNER}"
TOKEN="alloc-${OWNER}-$$-$(date +%s%N)-${RANDOM}${RANDOM}"
PROBE_N=0

D_LIMIT_US=""

now_us() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    printf '%s' "${EPOCHREALTIME//[.,]/}"
  else
    printf '%s' "$(( $(date +%s%N) / 1000 ))"
  fi
}

# every Docker client call is bounded; inside a cleanup budget the remaining budget caps each call
d() {
  local tlim_us=$((DOCKER_TIMEOUT * 1000000)) rem fmt
  if [ -n "$D_LIMIT_US" ]; then
    rem=$((D_LIMIT_US - $(now_us)))
    if [ "$rem" -le 0 ]; then return 124; fi
    [ "$rem" -lt "$tlim_us" ] && tlim_us="$rem"
  fi
  fmt="$(printf '%d.%06d' $((tlim_us / 1000000)) $((tlim_us % 1000000)))"
  timeout --kill-after=3 "$fmt" docker "$@"
}

begin_cleanup() { D_LIMIT_US=$(( $(now_us) + CLEANUP_BUDGET * 1000000 )); }
end_cleanup() { D_LIMIT_US=""; }

state_write() {
  # $1 container_id (empty while pending) $2 token $3 image_id $4 launch_image_id $5 stage
  [ -n "$STATE" ] || return 1
  local tmp="${STATE}.tmp.$$"
  printf '{"owner":"%s","name":"%s","container_id":"%s","alloc_token":"%s","image":"%s","image_id":"%s","launch_image_id":"%s","port":"%s","stage":"%s"}\n' \
    "$OWNER" "$NAME" "$1" "$2" "$IMAGE" "$3" "$4" "$PORT" "$5" > "$tmp" || return 1
  mv -f "$tmp" "$STATE" || return 1
}

state_get() {
  [ -n "$STATE" ] && [ -f "$STATE" ] || return 1
  sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p" "$STATE" | head -n1
}

# prints "<id>|<owner>|<alloc_token>" for a container reference (id or name); rc 0 found, 3 absent, 2 error
inspect_ref() {
  local out rc
  out="$(d inspect --format '{{.Id}}|{{index .Config.Labels "gates.owner"}}|{{index .Config.Labels "gates.alloc_token"}}' "$1" 2>&1)"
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

# ids of containers carrying BOTH our owner label and the given allocation token (exact id list)
scoped_ids() {
  local out
  out="$(d ps -aq --no-trunc --filter "label=gates.owner=$OWNER" --filter "label=gates.alloc_token=$1" 2>/dev/null)" || return 1
  printf '%s\n' $out
  return 0
}

remove_id() {
  local id="$1" still
  d rm -f "$id" >/dev/null 2>&1 || true
  if still="$(d inspect --format '{{.Id}}' "$id" 2>&1)"; then
    echo "PG_LEFTOVER id=$id"; return 1
  fi
  case "${still,,}" in
    *"no such"*) return 0 ;;
    *) echo "PG_TEARDOWN_UNVERIFIED id=$id"; return 1 ;;
  esac
}

# reconcile every container matching owner+token: verify each id/label tuple, remove it, and confirm
# scoped absence. Returns 0 only when the token has zero containers left.
reconcile_scoped() {
  local token="$1" ids id info fid fowner ftoken left
  ids="$(scoped_ids "$token")" || { echo "PG_SCOPED_QUERY_FAILED token=$token"; return 1; }
  for id in $ids; do
    info="$(inspect_ref "$id")" || { echo "PG_SCOPED_UNVERIFIED id=$id"; return 1; }
    fid="${info%%|*}"; rest="${info#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
    if [ "$fid" != "$id" ] || [ "$fowner" != "$OWNER" ] || [ "$ftoken" != "$token" ]; then
      echo "PG_SCOPED_MISMATCH id=$id owner=$fowner token=$ftoken"; return 1
    fi
    remove_id "$fid" || return 1
  done
  left="$(scoped_ids "$token")" || { echo "PG_SCOPED_QUERY_FAILED token=$token"; return 1; }
  if [ -n "$left" ]; then
    echo "PG_SCOPED_LEFTOVER token=$token ids=$(echo $left)"; return 1
  fi
  return 0
}

# remove any leftover fallback probe belonging to the given allocation token; require a successful
# final query and verified absence (a failed or timed-out list is never treated as empty)
reconcile_probes() {
  local token="${1:-$TOKEN}"
  local out id info fprobe fowner fid rest left
  out="$(d ps -aq --no-trunc --filter "label=gates.probe_of=$token" 2>/dev/null)" || {
    echo "PG_PROBE_QUERY_FAILED token=$token"; return 1
  }
  for id in $out; do
    info="$(d inspect --format '{{.Id}}|{{index .Config.Labels "gates.owner"}}|{{index .Config.Labels "gates.probe"}}' "$id" 2>&1)" || {
      echo "PG_PROBE_UNVERIFIED id=$id"; return 1
    }
    fid="${info%%|*}"; rest="${info#*|}"; fowner="${rest%%|*}"; fprobe="${rest#*|}"
    if [ "$fid" != "$id" ] || [ "$fowner" != "$OWNER" ] || [ "$fprobe" != "1" ]; then
      echo "PG_PROBE_UNVERIFIED id=$id"; return 1
    fi
    remove_id "$fid" || return 1
  done
  left="$(d ps -aq --no-trunc --filter "label=gates.probe_of=$token" 2>/dev/null)" || {
    echo "PG_PROBE_QUERY_FAILED token=$token"; return 1
  }
  if [ -n "$left" ]; then
    echo "PG_PROBE_LEFTOVER token=$token"; return 1
  fi
  return 0
}

drop_state_if() {
  # remove the receipt only when the caller proved scoped absence and the receipt is still ours
  local powner ptoken
  powner="$(state_get owner || true)"; ptoken="$(state_get alloc_token || true)"
  if [ "$powner" = "$OWNER" ] && [ "$ptoken" = "$1" ]; then
    rm -f "$STATE" 2>/dev/null || true
  fi
}

big_id() {
  case "$1" in
    ''|*[!0-9a-f]*) return 1 ;;
  esac
  [ "${#1}" -eq 64 ]
}

tcp_probe() {
  timeout --kill-after=1 "$1" bash -c "exec 3<>\"/dev/tcp/127.0.0.1/${PORT}\"" 2>/dev/null
}

sql_probe() {
  # $1 = wall-clock limit; both pipeline components (exact-output check included) must succeed.
  # Fallback probe gets a unique name + token and is reconciled under the cleanup budget.
  local tlim="$1" pname rc
  local -a pst
  if command -v psql >/dev/null 2>&1; then
    timeout --kill-after=2 "$tlim" psql "$URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'
    pst=("${PIPESTATUS[@]}")
    if [ "${pst[0]:-1}" -eq 0 ] && [ "${pst[1]:-1}" -eq 0 ]; then return 0; fi
    return 1
  fi
  PROBE_N=$((PROBE_N + 1))
  pname="gates-probe-${TOKEN}-${PROBE_N}"
  timeout --kill-after=2 "$tlim" docker run --rm --pull=never --network=host --name "$pname" \
    --label "gates.owner=$OWNER" --label "gates.alloc_token=$TOKEN" \
    --label "gates.probe=1" --label "gates.probe_of=$TOKEN" \
    --entrypoint psql "$IMAGE" "$URL" -v ON_ERROR_STOP=1 -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'
  pst=("${PIPESTATUS[@]}")
  rc=1
  if [ "${pst[0]:-1}" -eq 0 ] && [ "${pst[1]:-1}" -eq 0 ]; then rc=0; fi
  begin_cleanup
  if ! reconcile_probes "$TOKEN"; then
    end_cleanup
    SQL_CLEANUP_FAILED=1
    echo "PG_PROBE_UNVERIFIED probe=$pname"
    return 1
  fi
  end_cleanup
  return "$rc"
}

case "$ACTION" in
  start)
    [ -n "$STATE" ] || { echo "PG_STATE_PATH_MISSING name=$NAME"; exit 1; }
    # an unresolved receipt from an earlier run must never be overwritten by a same-path restart
    if [ -f "$STATE" ]; then
      powner="$(state_get owner || true)"
      ptoken="$(state_get alloc_token || true)"
      pstage="$(state_get stage || true)"
      if [ "$powner" != "$OWNER" ]; then
        echo "PG_STATE_OWNER_MISMATCH persisted=$powner owner=$OWNER"; exit 1
      fi
      echo "PG_STATE_UNRESOLVED name=$NAME token=${ptoken:-missing} stage=${pstage:-unknown}"; exit 70
    fi
    state="$(inspect_ref "$NAME")"
    irc=$?
    if [ "$irc" -eq 2 ]; then echo "PG_INSPECT_FAILED name=$NAME"; exit 70; fi
    if [ "$irc" -eq 0 ]; then
      rest="${state#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
      echo "PG_COLLISION name=$NAME id=${state%%|*} owner=$fowner token=$ftoken"; exit 3
    fi
    image_id="$(d image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null)" || {
      echo "PG_IMAGE_ABSENT image=$IMAGE"; exit 2
    }
    if [ "$image_id" != "sha256:${IMAGE_DIGEST#sha256:}" ]; then
      echo "PG_IMAGE_IDENTITY_MISMATCH image=$IMAGE image_id=$image_id"; exit 2
    fi
    # durable reservation BEFORE create: pending receipt carries the unique allocation token
    if ! state_write "" "$TOKEN" "$image_id" "" "pending"; then
      echo "PG_STATE_WRITE_FAILED name=$NAME stage=reserve"; exit 1
    fi
    id="$(d create --pull=never --label "gates.owner=$OWNER" --label "gates.alloc_token=$TOKEN" \
      --name "$NAME" --tmpfs /var/lib/postgresql/data:rw,size=128m \
      -e POSTGRES_HOST_AUTH_METHOD=trust -p "127.0.0.1:${PORT}:5432" "$IMAGE" 2>/dev/null)"
    drc=$?
    if [ "$drc" -ne 0 ] || ! big_id "$id"; then
      if [ "$drc" -eq 124 ] || [ "$drc" -eq 137 ]; then
        # ambiguous client timeout: the daemon request may still commit; keep pending receipt + token
        echo "PG_ALLOC_UNKNOWN name=$NAME token=$TOKEN stage=pending timeout"
        exit 70
      fi
      # reconcile only containers carrying our token; a same-owner racer has a different token
      begin_cleanup
      if ! reconcile_scoped "$TOKEN"; then
        end_cleanup
        echo "PG_ALLOC_UNVERIFIED name=$NAME token=$TOKEN"; exit 70
      fi
      end_cleanup
      state="$(inspect_ref "$NAME")"
      irc=$?
      if [ "$irc" -eq 2 ]; then echo "PG_ALLOC_UNKNOWN name=$NAME"; exit 70; fi
      if [ "$irc" -eq 0 ]; then
        rest="${state#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
        if [ "$fowner" = "$OWNER" ] && [ "$ftoken" = "$TOKEN" ]; then
          echo "PG_ALLOC_UNVERIFIED name=$NAME id=${state%%|*}"; exit 70
        fi
        drop_state_if "$TOKEN"
        echo "PG_COLLISION name=$NAME id=${state%%|*} owner=$fowner token=$ftoken"; exit 3
      fi
      drop_state_if "$TOKEN"
      echo "PG_START_FAILED port=$PORT name=$NAME"; exit 1
    fi
    # bind the exact full ID to the receipt BEFORE start
    if ! state_write "$id" "$TOKEN" "$image_id" "" "bound"; then
      begin_cleanup
      if reconcile_scoped "$TOKEN"; then end_cleanup; drop_state_if "$TOKEN"; else end_cleanup; fi
      echo "PG_STATE_WRITE_FAILED name=$NAME id=$id stage=bind"; exit 1
    fi
    if ! d start "$id" >/dev/null 2>&1; then
      begin_cleanup
      if reconcile_scoped "$TOKEN"; then
        end_cleanup
        drop_state_if "$TOKEN"
        echo "PG_START_FAILED port=$PORT name=$NAME id=$id"; exit 1
      fi
      end_cleanup
      echo "PG_START_UNVERIFIED port=$PORT name=$NAME id=$id"; exit 70
    fi
    launch_image="$(d inspect --format '{{.Image}}' "$id" 2>/dev/null)"
    if [ -z "$launch_image" ]; then
      begin_cleanup
      if reconcile_scoped "$TOKEN"; then
        end_cleanup
        drop_state_if "$TOKEN"
        echo "PG_INSPECT_FAILED name=$NAME id=$id"; exit 70
      fi
      end_cleanup
      echo "PG_INSPECT_UNVERIFIED name=$NAME id=$id"; exit 70
    fi
    if [ "$launch_image" != "$image_id" ]; then
      begin_cleanup
      if reconcile_scoped "$TOKEN"; then
        end_cleanup
        drop_state_if "$TOKEN"
        echo "PG_IMAGE_MISMATCH expected=$image_id launched=$launch_image id=$id"; exit 1
      fi
      end_cleanup
      echo "PG_IMAGE_MISMATCH_UNVERIFIED expected=$image_id launched=$launch_image id=$id"; exit 70
    fi
    if ! state_write "$id" "$TOKEN" "$image_id" "$launch_image" "ready"; then
      begin_cleanup
      if reconcile_scoped "$TOKEN"; then end_cleanup; drop_state_if "$TOKEN"; else end_cleanup; fi
      echo "PG_STATE_WRITE_FAILED name=$NAME id=$id stage=ready"; exit 1
    fi
    # one monotonic sub-second deadline for TCP connect + SQL + exact-output check across readiness;
    # acceptance after the advertised deadline is refused, and cleanup gets its own explicit budget
    ready=0
    probe_unverified=0
    SQL_CLEANUP_FAILED=0
    deadline_us=$(( $(now_us) + READY_BUDGET * 1000000 ))
    while :; do
      rem_us=$((deadline_us - $(now_us)))
      [ "$rem_us" -gt 0 ] || break
      tlim_us=$((PROBE_TIMEOUT * 1000000))
      [ "$rem_us" -lt "$tlim_us" ] && tlim_us="$rem_us"
      tlim="$(printf '%d.%06d' $((tlim_us / 1000000)) $((tlim_us % 1000000)))"
      if tcp_probe "$tlim"; then
        rem_us=$((deadline_us - $(now_us)))
        [ "$rem_us" -gt 0 ] || break
        slimit_us=$((PROBE_TIMEOUT * 1000000))
        [ "$rem_us" -lt "$slimit_us" ] && slimit_us="$rem_us"
        slimit="$(printf '%d.%06d' $((slimit_us / 1000000)) $((slimit_us % 1000000)))"
        sql_probe "$slimit"
        prc=$?
        if [ "$SQL_CLEANUP_FAILED" -eq 1 ]; then probe_unverified=1; break; fi
        if [ "$prc" -eq 0 ]; then
          if [ "$(now_us)" -lt "$deadline_us" ]; then ready=1; fi
          break
        fi
      fi
      sleep 0.5
    done
    if [ "$probe_unverified" -eq 1 ]; then
      echo "PG_PROBE_UNVERIFIED port=$PORT name=$NAME id=$id token=$TOKEN"; exit 70
    fi
    if [ "$ready" -ne 1 ]; then
      begin_cleanup
      if reconcile_probes "$TOKEN" && reconcile_scoped "$TOKEN"; then
        end_cleanup
        drop_state_if "$TOKEN"
        echo "PG_NOT_READY port=$PORT name=$NAME id=$id elapsed=$SECONDS"; exit 1
      fi
      end_cleanup
      echo "PG_TEARDOWN_UNVERIFIED port=$PORT name=$NAME id=$id token=$TOKEN"; exit 70
    fi
    begin_cleanup
    if ! reconcile_probes "$TOKEN"; then
      end_cleanup
      echo "PG_PROBE_UNVERIFIED port=$PORT name=$NAME id=$id token=$TOKEN"; exit 70
    fi
    end_cleanup
    echo "PG_READY port=$PORT name=$NAME image=$IMAGE image_id=$image_id launch_image_id=$launch_image id=$id token=$TOKEN owner=$OWNER"
    exit 0
    ;;
  stop)
    persisted="$(state_get container_id || true)"
    powner="$(state_get owner || true)"
    ptoken="$(state_get alloc_token || true)"
    pstage="$(state_get stage || true)"
    if [ -n "$STATE" ] && [ -f "$STATE" ]; then
      if [ "$powner" != "$OWNER" ]; then
        echo "PG_STATE_OWNER_MISMATCH persisted=$powner owner=$OWNER"; exit 1
      fi
      if [ -z "$ptoken" ]; then
        echo "PG_STATE_TOKEN_MISSING name=$NAME"; exit 1
      fi
      if [ -n "$persisted" ]; then
        info="$(inspect_ref "$persisted")"
        irc=$?
        if [ "$irc" -eq 0 ]; then
          fid="${info%%|*}"; rest="${info#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
          if [ "$fid" != "$persisted" ]; then
            echo "PG_ID_MISMATCH found=$fid persisted=$persisted"; exit 1
          fi
          if [ "$fowner" != "$OWNER" ]; then
            echo "PG_FOREIGN_CONTAINER id=$fid owner=$fowner"; exit 1
          fi
          if [ "$ftoken" != "$ptoken" ]; then
            echo "PG_TOKEN_MISMATCH id=$fid token=$ftoken persisted=$ptoken"; exit 1
          fi
          remove_id "$fid" || exit 1
          begin_cleanup
          if ! reconcile_probes "$ptoken" || ! reconcile_scoped "$ptoken"; then
            end_cleanup
            echo "PG_TEARDOWN_UNVERIFIED name=$NAME id=$fid token=$ptoken"; exit 70
          fi
          end_cleanup
          drop_state_if "$ptoken"
          echo "PG_STOPPED name=$NAME id=$fid owner=$OWNER token=$ptoken"
          exit 0
        fi
        if [ "$irc" -eq 2 ]; then echo "PG_TEARDOWN_UNVERIFIED id=$persisted"; exit 70; fi
        # id absent: verify scoped absence before dropping the receipt, and never touch a foreign name
        begin_cleanup
        if ! reconcile_probes "$ptoken" || ! reconcile_scoped "$ptoken"; then
          end_cleanup
          echo "PG_TEARDOWN_UNVERIFIED name=$NAME id=$persisted"; exit 70
        fi
        end_cleanup
        state="$(inspect_ref "$NAME")"
        irc=$?
        if [ "$irc" -eq 2 ]; then echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; fi
        if [ "$irc" -eq 0 ]; then
          rest="${state#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
          if [ "$fowner" != "$OWNER" ] || [ "$ftoken" != "$ptoken" ]; then
            echo "PG_ID_MISMATCH name=$NAME found=${state%%|*} persisted=$persisted"
            exit 1
          fi
          echo "PG_SCOPED_MISMATCH name=$NAME found=${state%%|*}"; exit 70
        fi
        drop_state_if "$ptoken"
        echo "PG_STOPPED name=$NAME id=$persisted owner=$OWNER (already absent)"
        exit 0
      fi
      # pending receipt (reserved, no bound ID yet): token-scoped reconciliation only; an ambiguous
      # create may still commit, so absence is verified again after a short settle before dropping
      begin_cleanup
      if ! reconcile_probes "$ptoken" || ! reconcile_scoped "$ptoken"; then
        end_cleanup
        echo "PG_TEARDOWN_UNVERIFIED name=$NAME stage=${pstage:-pending} token=$ptoken"; exit 70
      fi
      end_cleanup
      state="$(inspect_ref "$NAME")"
      irc=$?
      if [ "$irc" -eq 2 ]; then echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; fi
      if [ "$irc" -eq 0 ]; then
        rest="${state#*|}"; fowner="${rest%%|*}"; ftoken="${rest#*|}"
        if [ "$fowner" = "$OWNER" ] && [ "$ftoken" = "$ptoken" ]; then
          echo "PG_SCOPED_MISMATCH name=$NAME found=${state%%|*}"; exit 70
        fi
        drop_state_if "$ptoken"
        echo "PG_STOPPED name=$NAME owner=$OWNER state=pending_absent collision=foreign id=${state%%|*}"
        exit 0
      fi
      sleep 1
      begin_cleanup
      if ! reconcile_probes "$ptoken" || ! reconcile_scoped "$ptoken"; then
        end_cleanup
        echo "PG_TEARDOWN_UNVERIFIED name=$NAME stage=${pstage:-pending} token=$ptoken"; exit 70
      fi
      end_cleanup
      state="$(inspect_ref "$NAME")"
      irc=$?
      if [ "$irc" -eq 2 ]; then echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; fi
      if [ "$irc" -eq 0 ]; then
        echo "PG_SCOPED_MISMATCH name=$NAME found=${state%%|*}"; exit 70
      fi
      drop_state_if "$ptoken"
      echo "PG_STOPPED name=$NAME owner=$OWNER state=no_acquisition"
      exit 0
    fi
    state="$(inspect_ref "$NAME")"
    irc=$?
    if [ "$irc" -eq 2 ]; then echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; exit 70; fi
    if [ "$irc" -eq 0 ]; then
      echo "PG_STATE_MISSING name=$NAME id=${state%%|*}"; exit 1
    fi
    echo "PG_STOPPED name=$NAME owner=$OWNER state=no_acquisition"
    exit 0
    ;;
  *)
    echo "usage: $0 <port> start|stop"
    exit 2
    ;;
esac
