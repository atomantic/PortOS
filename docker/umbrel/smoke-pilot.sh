#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${PORTOS_PILOT_ENV_FILE:?Set the path to the private pilot env file}"
compose() {
  docker compose --env-file "$PORTOS_PILOT_ENV_FILE" -p portos-umbrel-pilot -f compose.pilot.yml "$@"
}
base=http://127.0.0.1:45555
cookies=$(mktemp)
trap 'rm -f "$cookies"' EXIT HUP INT TERM
login() {
  # Test fixtures use a generated hex password. Pass it over stdin, not argv.
  awk -F= '$1=="PORTOS_PILOT_APP_PASSWORD" && $2 ~ /^[a-f0-9]+$/ {printf "{\"password\":\"%s\"}", $2}' "$PORTOS_PILOT_ENV_FILE" |
    curl --fail --silent --show-error -c "$cookies" -H 'Content-Type: application/json' --data-binary @- "$base/api/auth/login" >/dev/null
}
ready() {
  for _ in $(seq 1 180); do
    if curl --max-time 2 --silent --fail "$base/api/system/health" >/dev/null; then return 0; fi
    sleep 1
  done
  compose logs --tail 35 portos >&2
  return 1
}
compose config --quiet
[ "$(docker image inspect portos-umbrel-pilot:local --format '{{.Os}}/{{.Architecture}}')" = linux/amd64 ]
compose up -d
ready
curl --fail --silent --show-error "$base/" | grep -q '<div id="root">'
compose exec -T db psql --username portos --dbname portos -tAc "select extname from pg_extension where extname='vector'" | grep -qx vector
marker="umbrel-pilot-$(date +%s)-$$"
entry="$base/api/brain/daily-log/2000-01-01"
[ "$(curl --silent --output /dev/null --write-out '%{http_code}' "$entry")" = 401 ]
login
curl -b "$cookies" --silent --show-error --fail -H 'Content-Type: application/json' \
  -d "{\"text\":\"$marker\"}" "$entry/append" | grep -q "$marker"
compose up -d --force-recreate --no-deps portos
ready
login
curl -b "$cookies" --silent --show-error --fail "$entry" | grep -q "$marker"
printf '%s\n' 'PASS: amd64 image, UI entry, authentication, PostgreSQL vector extension, and Brain note persisted across container replacement.'
