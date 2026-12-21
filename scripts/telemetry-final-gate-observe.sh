#!/usr/bin/env bash
# Sanitized observation harness for the player-telemetry enable gate.
# Provisioning (pinned image, PG, backend flag toggles, real client) is described
# in docs/player-telemetry.md; this harness replays the evidence reads.
# Required: BASE, COOKIE, SERVER_ID, PG_CONTAINER, MC_CONTAINER.
set -euo pipefail
: "${BASE:?}" "${COOKIE:?}" "${SERVER_ID:?}" "${PG_CONTAINER:?}" "${MC_CONTAINER:?}"
api() { curl -sS -b "$COOKIE" -H "origin: $BASE" "$BASE/api/servers/$SERVER_ID/$1"; }
echo "== summary"; api players/summary; echo
echo "== events"; api players/events; echo
echo "== statistics"; api players/statistics; echo
echo "== db"; docker exec "$PG_CONTAINER" psql -U minepanel -d minepanel -Atc \
  "select count(*) from player_events; select count(*) from player_sessions; select closure_code,count(*) from player_sessions group by closure_code; select end_reason,count(*) from player_observation_segments group by end_reason; select generation,expires_at>now() from player_collector_lease;"
echo "== rcon"; docker exec "$MC_CONTAINER" sh -c 'timeout 8 rcon-cli list; timeout 8 rcon-cli whitelist list' 2>&1
echo "== network"; docker inspect "$MC_CONTAINER" --format '{{.HostConfig.Privileged}} {{json .HostConfig.PortBindings}} {{json .HostConfig.Binds}}'
echo "== image"; docker inspect "$MC_CONTAINER" --format '{{.Config.Image}} {{.Image}}'
