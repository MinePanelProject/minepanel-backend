#!/usr/bin/env bash
# gates-e2e.sh — disposable PostgreSQL for gates.sh `e2e` / `witness` modes (MinePanel adapter).
# usage: bash scripts/gates-e2e.sh <port> start|stop
# Ownership: container name gates-pg-<GATES_OWNER>; only that container is ever removed,
# so a partial start from a killed run is cleaned by its own teardown, never another run's.
set -uo pipefail
PORT="${1:?port}"
ACTION="${2:?start|stop}"
OWNER="${GATES_OWNER:-adhoc-$$}"
NAME="gates-pg-${OWNER}"
IMAGE="${GATES_PG_IMAGE:-postgres:16-alpine}"

case "$ACTION" in
  start)
    docker rm -f "$NAME" >/dev/null 2>&1
    if ! docker run -d --rm --name "$NAME" -e POSTGRES_HOST_AUTH_METHOD=trust \
        -p "127.0.0.1:${PORT}:5432" "$IMAGE" >/dev/null; then
      docker rm -f "$NAME" >/dev/null 2>&1
      echo "PG_START_FAILED port=$PORT name=$NAME"
      exit 1
    fi
    for _ in $(seq 1 40); do
      if docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1; then
        echo "PG_READY port=$PORT name=$NAME image=$IMAGE"
        exit 0
      fi
      sleep 0.5
    done
    docker rm -f "$NAME" >/dev/null 2>&1
    echo "PG_NOT_READY port=$PORT name=$NAME"
    exit 1
    ;;
  stop)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if docker ps -a --format '{{.Names}}' | grep -qx "$NAME"; then
      echo "PG_LEFTOVER name=$NAME"
      exit 1
    fi
    echo "PG_STOPPED name=$NAME"
    exit 0
    ;;
  *)
    echo "usage: $0 <port> start|stop"
    exit 2
    ;;
esac
