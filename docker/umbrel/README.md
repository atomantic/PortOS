# Umbrel pilot (development only)

This is a loopback-only amd64 development harness, not an installable Umbrel App Store package. It runs the PortOS HTTP server and a separate PostgreSQL/pgvector database without running the workstation installer. The pilot does not launch the browser, CoS runner, or Autofixer sidecars, and does not publish or launch a model. Do not point any service at an existing PortOS database or data directory.

From the repository root after initializing bundled submodules, with Docker Compose 2.24.4 or later (the pilot inherits the canonical database image and resets its host ports):

```sh
docker build --platform linux/amd64 -f docker/umbrel/Dockerfile -t portos-umbrel-pilot:local .
umask 077
export PORTOS_PILOT_ENV_FILE="$(mktemp)"
printf 'PORTOS_PILOT_DB_PASSWORD=%s\nPORTOS_PILOT_APP_PASSWORD=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > "$PORTOS_PILOT_ENV_FILE"
docker/umbrel/smoke-pilot.sh
```

Keep the same private env file for that database; PostgreSQL only consumes the bootstrap password on first init. The stack uses the fixed, dedicated `portos-umbrel-pilot` Docker project and named volumes. The smoke test intentionally writes a synthetic note. It validates container replacement with the same image, not a schema-changing release upgrade.

For a browser check on the dev Umbrel, access the loopback service via an authenticated SSH forward instead of opening a host-network port. The next packaging step is a digest-pinned image plus the Umbrel community-store manifest and a proxy verified to be restricted to private access, with privately scoped database access, durable storage, and no Docker socket or other app data mounted. Require owner authorization for the install and verify auth, realtime updates, and backup/restore through the actual Umbrel entry point before calling it a release.

## First-run walkthrough

Sign in to the pilot. The dashboard shows a short checklist: **Where do you want to start?**, then **Host security**, **AI provider** and **Tailscale HTTPS**. Open **Settings → Setup** and confirm that the **Setup & Capabilities** page loads. For a check without AI, open **Brain → Daily Log**, type one test line in the quick append field and choose **Append**. Refresh the page and confirm that the line is still there. If a local model already works, open **Models → Playground**, select it and send a short synthetic input. Remote/API connections and hardware-specific setup still use the existing provider screens. Mind and Media Gen remain opt-in.

A private pilot bundle contains the image archive and checksum, this Compose project, the root `docker-compose.yml` for the pinned database image, and the SQL initializer. Transfer the entire bundle to the **separate test Umbrel**, not an existing node host. Run `docker/umbrel/start-pilot.sh --new-test-umbrel` there as the operator. For access from your Mac, forward the pilot’s loopback port with `ssh -N -L 127.0.0.1:45555:127.0.0.1:45555 NEW_UMBREL_ALIAS` and open `http://127.0.0.1:45555/capabilities`. Use the generated app password from the bundle’s private `pilot.env` on the test host. Do not share that file. The database and app data live in named volumes; stopping the Compose project does not delete them.

This pilot is not a community App Store listing. On-device auth, private-only proxy behavior, model connectivity, and a schema-changing upgrade remain release acceptance checks. Never expose the administration UI, API, sockets or host controls through a public proxy or forwarding service.
