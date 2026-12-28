#!/usr/bin/env bash
# gates-e2e.sh — disposable PostgreSQL for gates.sh `e2e` / `witness` modes (MinePanel adapter).
# usage: GATES_OWNER=<owner> bash scripts/gates-e2e.sh <port> start|stop
# Ownership: explicit GATES_OWNER is required (gates.sh passes its run_id). The container is
# named gates-pg-<owner> and labelled gates.owner=<owner>. Start refuses a name collision and
# never removes a container it did not create. Stop inspects the container, refuses if the
# owner label differs, and removes only that container ID. Hard-kill recovery (finally cannot
# run): rerun `GATES_OWNER=<old-owner> bash scripts/gates-e2e.sh <port> stop`.
# Readiness: published loopback TCP port plus SQL `SELECT 1` through that endpoint (not the
# container's internal Unix socket / entrypoint temporary server).
set -uo pipefail
PORT="${1:?port}"
ACTION="${2:?start|stop}"
OWNER="${GATES_OWNER:?explicit GATES_OWNER required}"
case "$OWNER" in
  *[!A-Za-z0-9_.-]*) echo "PG_INVALID_OWNER owner=$OWNER"; exit 2 ;;
esac
NAME="gates-pg-${OWNER}"
IMAGE="${GATES_PG_IMAGE:-postgres:16-alpine}"

# inspect_container: prints "FOUND <id> <owner-label>" | "ABSENT"; rc 1 = docker failure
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

remove_owned() {
  local state label id
  state="$(inspect_container)" || { echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; return 1; }
  case "$state" in
    ABSENT*) return 0 ;;
    "FOUND "*) ;;
    *) echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; return 1 ;;
  esac
  id="${state#FOUND }"
  label="${id#* }"
  id="${id%% *}"
  if [ "$label" != "$OWNER" ]; then
    echo "PG_FOREIGN_CONTAINER name=$NAME owner=$label id=$id"
    return 1
  fi
  if ! docker rm -f "$id" >/dev/null 2>&1; then
    echo "PG_STOP_FAILED name=$NAME id=$id"
    return 1
  fi
  state="$(inspect_container)" || { echo "PG_TEARDOWN_UNVERIFIED name=$NAME"; return 1; }
  case "$state" in
    ABSENT*) return 0 ;;
    *) echo "PG_LEFTOVER name=$NAME id=$id"; return 1 ;;
  esac
}

case "$ACTION" in
  start)
    state="$(inspect_container)" || { echo "PG_INSPECT_FAILED name=$NAME"; exit 1; }
    case "$state" in
      ABSENT*) ;;
      *) echo "PG_COLLISION name=$NAME"; exit 3 ;;
    esac
    id="$(docker run -d --pull=never --label "gates.owner=$OWNER" --name "$NAME" \
      -e POSTGRES_HOST_AUTH_METHOD=trust -p "127.0.0.1:${PORT}:5432" "$IMAGE" 2>/dev/null)" || {
      remove_owned >/dev/null 2>&1 || true
      echo "PG_START_FAILED port=$PORT name=$NAME"
      exit 1
    }
    ready=0
    for _ in $(seq 1 60); do
      if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
        exec 3>&- 3<&- 2>/dev/null || true
        if docker exec "$NAME" psql -h 127.0.0.1 -p 5432 -U postgres -d postgres -tAc 'SELECT 1' 2>/dev/null | grep -qx '1'; then
          ready=1
          break
        fi
      fi
      sleep 0.5
    done
    if [ "$ready" -ne 1 ]; then
      remove_owned >/dev/null 2>&1 || true
      echo "PG_NOT_READY port=$PORT name=$NAME"
      exit 1
    fi
    echo "PG_READY port=$PORT name=$NAME image=$IMAGE id=$id owner=$OWNER"
    exit 0
    ;;
  stop)
    if remove_owned; then
      echo "PG_STOPPED name=$NAME owner=$OWNER"
      exit 0
    fi
    exit 1
    ;;
  *)
    echo "usage: $0 <port> start|stop"
    exit 2
    ;;
esac
