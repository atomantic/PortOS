#!/bin/sh
# Invoke as the operator, from the privately transferred bundle. Escalation
# applies to Docker only; this script never modifies user/group membership.
set -eu
cd "$(dirname "$0")"
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) ;;
  *) printf '%s\n' 'Use this amd64 bundle on the separate Linux test Umbrel.' >&2; exit 1 ;;
esac
if [ "$(id -u)" -eq 0 ]; then
  printf '%s\n' 'Run as your own user, not as root. Docker may prompt for sudo.' >&2
  exit 1
fi
if [ "${1:-}" != "--new-test-umbrel" ] || [ "$#" -ne 1 ]; then
  printf '%s\n' 'Run with --new-test-umbrel after confirming this is the separate test host.' >&2
  exit 1
fi
docker_cmd() {
  if [ "$use_sudo" = yes ]; then sudo docker "$@"; else docker "$@"; fi
}
cd ../..
bundle=$PWD
sha256sum -c portos-image.sha256
use_sudo=no
if ! docker info >/dev/null 2>&1; then use_sudo=yes; fi
docker_cmd info >/dev/null
umask 077
# Keep credentials for existing volumes; never reset a previously seeded install.
if [ ! -f "$bundle/pilot.env" ]; then
  db_password="$(openssl rand -hex 32)"
  app_password="$(openssl rand -hex 32)"
  (set -C; printf 'PORTOS_PILOT_DB_PASSWORD=%s\nPORTOS_PILOT_APP_PASSWORD=%s\n' "$db_password" "$app_password" > pilot.env)
  unset db_password app_password
fi
docker_cmd load -i portos-image.tar.gz
docker_cmd compose --env-file pilot.env -p portos-umbrel-pilot -f docker/umbrel/compose.pilot.yml up -d
printf '%s\n' 'PortOS pilot started at host loopback port 45555. Use an authenticated SSH forward. The PortOS password is in the private pilot.env file.'
