# Umbrel pilot (development only)

This is a loopback-only amd64 development harness, not an installable Umbrel App Store package. It runs the PortOS HTTP server and a separate PostgreSQL/pgvector database without running the workstation installer. The pilot does not launch the browser, CoS runner, or Autofixer sidecars, and does not publish or launch a model. Do not point any service at an existing PortOS database or data directory.

From the repository root after initializing bundled submodules:

```sh
docker build --platform linux/amd64 -f docker/umbrel/Dockerfile -t portos-umbrel-pilot:local .
umask 077
export PORTOS_PILOT_ENV_FILE="$(mktemp)"
printf 'PORTOS_PILOT_DB_PASSWORD=%s\nPORTOS_PILOT_APP_PASSWORD=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$PORTOS_PILOT_ENV_FILE"
docker/umbrel/smoke-pilot.sh
```

Keep the same private env file for that database; PostgreSQL only consumes the bootstrap password on first init. The stack uses the fixed, dedicated `portos-umbrel-pilot` Docker project and named volumes. The smoke test intentionally writes a synthetic note. It validates container replacement with the same image, not a schema-changing release upgrade.

For a browser check on the dev Umbrel, access the loopback service via an authenticated SSH forward instead of opening a host-network port. The next packaging step is a digest-pinned image plus the Umbrel community-store manifest and authenticated app proxy, with privately scoped database access, durable storage, and no Docker socket or other app data mounted. Require owner authorization for the install and verify auth, realtime updates, and backup/restore through the actual Umbrel entry point before calling it a release.
