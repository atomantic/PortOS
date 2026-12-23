# Port Allocation Guide

PortOS uses a contiguous port allocation scheme to make it easy to understand which ports are in use and which are available.

## Port Allocation Standard

Give each app a contiguous range and label each port by its purpose. See the
[port allocation implementation](internal/PORT_ALLOCATION.md) for the maintainer reference.

### Port Labels

Common port labels:
- `api` - REST API server
- `api-local` - Loopback-only HTTP mirror of an API that is served over HTTPS
- `ui` - Web UI / frontend
- `devUi` - Vite dev server for a UI that production serves from its API process
- `cdp` - Chrome DevTools Protocol
- `health` - Health check endpoint
- `ws` - WebSocket server

Managed setup and update commands target the same API port as PM2 and
ignore a generic shell `PORT`. `PORTOS_HTTP_PORT` still overrides the loopback
mirror through the environment or `.env`. A standalone server
may explicitly use `PORT` for a custom listener; these managed maintenance
commands target the PM2 listener.

The canonical API port uses the install's helpers. A spare `PORT` or
`PORTOS_SMOKE_BOOT=1` disables shared access to the CoS runner, PortOS Browser,
Whisper, JEV, realtime voice, and all PM2-managed local model runtimes
(llama-server, MTPLX, Slotstream, Splash, mkserve, and oMLX) by default.
`PORTOS_SHARED_SIDECARS=1` opts into sharing those helpers and
`PORTOS_SHARED_SIDECARS=0` disables sharing on any API port. Keep the API
and all helpers private.

An explicit `COS_RUNNER_URL` is used even when sharing is disabled. The
browser can likewise use an explicit `CDP_HOST` or `CDP_PORT`, or a nondefault
address in the browser config. When an isolated server has a custom CDP
address only, browser health reads the CDP listener directly. Managing the
install's browser process through PM2 requires sharing.

On a shared-sidecar install the server always probes the browser at `PORTS.CDP`
and `PORTS.CDP_HEALTH` on `127.0.0.1`; the saved `cdpPort`, `healthPort` and
`cdpHost` in the browser config apply only to an isolated server.

## PortOS Port Allocations

| Port | Process | Label | Description |
|------|---------|-------|-------------|
| 5553 | portos-server | api-local | Loopback-only HTTP mirror of the API (only listens when HTTPS is active on 5555). Lets `http://localhost:5553` work without cert warnings. Override with `PORTOS_HTTP_PORT`. |
| 5554 | portos-ui | devUi | Vite dev server (React UI) — selected only by `npm run dev`; production starts exclude it and remove any stale PM2 entry. |
| 5555 | portos-server | api | Main API server — **always the user-facing port**. Switches between HTTP and HTTPS based on whether `data/certs/{cert,key}.pem` exists. |
| 5556 | portos-browser | cdp | Chrome DevTools Protocol |
| 5557 | portos-browser | health | Browser health check API |
| 5558 | portos-cos | api | CoS Agent Runner (isolated process) |
| 5559 | — | retired | Former Autofixer port reservation |
| 5560 | portos-autofixer | ui | Autofixer dashboard and API |
| 5561 | portos-db (Docker container) | - | Infrastructure dependency: PostgreSQL Docker container. Native mode uses system PostgreSQL on 5432. |
| 5562 | portos-whisper | whisper-server | Loopback whisper.cpp speech-to-text server. |
| 5563 | portos-server | eidoverse-host | Optional legacy HTTPS/WebSocket bridge for Eidoverse Worlds (on demand → loopback `:8940`). Prefer the same-origin path on `:5555` — `/eidoverse-host` plus root allowlist proxies — so a single-port Tailcat forward (`:15555` → remote ingress `:5565`) can embed the iframe. |
| 5564 | portos-slotstream | - | Loopback SSD-streaming MoE runtime. Optional PM2 process, started/stopped from Models → Runtimes. Never 11434 — that port is a PortOS-managed Ollama. |
| 5566 | jev sidecar (loopback) | - | Loopback openjev entailment scorer. Starts on the first scoring call and stops after ten idle minutes. See [decision classifier setup](./JEV_SETUP.md). |
| 5568 | portos-llama-server | - | Loopback llama.cpp speculative-decoding server. Optional PM2 process, started/stopped from Models → Runtimes. |
| 5569 | realtime voice sidecar | - | Loopback speech-to-speech Voice sidecar. Started on demand when a realtime Voice Call begins; stops after 10 idle minutes. |
| 8000 | portos-mtplx | - | Loopback MTPLX OpenAI-compatible API (upstream's own default, kept so the shipped provider presets match). Optional PM2 process, started/stopped from Models → Runtimes. See [MTPLX setup](./features/local-llm-runtimes.md#mtplx-on-apple-silicon). |
| 8001 | portos-splash | - | Loopback Splash API; managed from Models → Runtimes. |
| 8002 | portos-mkserve | - | Loopback mkserve API; managed from Models → Runtimes. |
| 8004 | portos-splash-companion | - | Opt-in loopback Glimmer companion, sharing the Splash installation; not started at boot. |
| 8003 | portos-omlx | - | Loopback oMLX API; managed from Models → Runtimes. See [oMLX setup](./features/local-llm-runtimes.md#omlx-on-apple-silicon). |
| 8005 | Rapid-MLX (operator-started) | - | Loopback Rapid-MLX OpenAI-compatible API. Operator-started with `--port 8005` (off its `:8000` default, which MTPLX holds) — PortOS never starts it. See [Rapid-MLX setup](./features/local-llm-runtimes.md#rapid-mlx-on-apple-silicon). |
| 18022 | PortOS model host | - | Opt-in bearer-authenticated inference queue for dedicated hosts; one active generation. See [fleet host](./features/fleet-llm-host.md). |
| 18020 | vLLM (Docker) | - | Loopback vLLM Qwen3.8-27B / DFlash 2 container on an RTX 3090 host. Started explicitly from host setup or by the operator. Dedicated hosting opts into Docker restart persistence. See [vLLM setup](./features/local-llm-runtimes.md#vllm-on-rtx-3090). |
| 18021 | SGLang (Docker) | - | Loopback SGLang Qwen3.8-27B container on a Hopper/Blackwell host. Operator-started (`docker compose up -d`) — PortOS never brings it up on boot. See [SGLang setup](./features/local-llm-runtimes.md#sglang-on-hopper-or-blackwell). |
| 5565 | Tailcat remote ingress (loopback) | - | On demand via managed serve; same HTTP/HTTPS as API, but transport-marked remote requests cannot invoke local-only MCP. |
| 15555 | tailcat forward (loopback) | - | Preferred local listener for federated peers over [tailcat](https://github.com/tailscale/tailcat) (`PORTS.TAILCAT_FORWARD` / `DEFAULT_TAILCAT_LOCAL_PORT`). Maps `127.0.0.1:15555` → remote ingress `:5565` (the remote side runs managed `tailcat serve`). Saved legacy remote ports are retained until explicitly changed. If busy, PortOS picks the next free port. Dial polarity / managed serve: [features/tailcat-peers.md](./features/tailcat-peers.md). |

## How `:5555`, `:5553`, and `:5554` Relate

These three ports are easy to confuse, so:

```
                          ┌─ :5555 ─ HTTPS app (Tailscale cert)            ← always user-facing
remote browser  ──────────┤
                          └─ :5555 ─ HTTP app (no cert)                    ← always user-facing

local scripts / curl  ────── :5553 ─ HTTP loopback mirror (HTTPS mode only, 127.0.0.1)

vite dev (npm run dev)  ──── :5554 ─ Vite dev server (dev only, separate process)
```

Rules of thumb:
1. **`:5555` is the only port a remote user ever needs.** The scheme (HTTP vs HTTPS) flips based on whether a TLS cert is provisioned (`npm run setup:cert`); the port number does not.
2. **`:5553` is a convenience for local terminals.** When HTTPS is on, `https://localhost:5555` would trip a cert warning (the cert covers `<machine>.<tailnet>.ts.net`, not `localhost`). The loopback HTTP mirror on `:5553` lets curl/scripts skip TLS entirely. It binds to `127.0.0.1` only — never reachable over the network.
3. **`:5554` is `vite dev` only.** In `npm run dev`, Vite serves the React UI from `:5554` and proxies `/api`, `/data` and `/socket.io` to `:5555`. Production startup and update recovery select the non-Vite PM2 apps and remove any stale `portos-ui` entry; the React build is served from `:5555` and `:5554` is unused.
   - Vite proxies the entire `/data` prefix. Production serves only defined routes and assets in server-owned namespaces. Unmatched requests in those namespaces return 404 so API clients and asset loaders never receive the SPA's HTML fallback.

Run `npm run setup:guide` to print the currently valid local URL, the exact trusted MagicDNS URL when available, and the next Tailscale/HTTPS prerequisite. The end-to-end walkthrough is in [SETUP.md](./SETUP.md).


## Eidoverse on a single port (tailcat)

A [tailcat](https://github.com/tailscale/tailcat) forward typically maps only `127.0.0.1:15555` → remote PortOS ingress `:5565`. The isolated ingress preserves the remote API boundary; forwarding directly to `:5555` would bypass it. The Eidoverse iframe used to point at `:5563`, which is not tunneled, and the renderer issues absolute root requests (`/ws`, `/version`, …) that would miss a path-prefix-only iframe.

PortOS now embeds via **`/eidoverse-host/`** on the same host+port as the UI. The API reverse-proxies that prefix to loopback `:8940` (prefix stripped) and, while the on-demand host is active, forwards an allowlist of Eidoverse root routes (including WebSocket `/ws`). `GET /embed-config` is terminated locally with a `parentOrigin` that preserves the browser `Host` (so `http://127.0.0.1:15555` works). The dedicated `:5563` bridge remains available as an optional/legacy listener.

## Defining ports in ecosystem.config.cjs

[PM2 configuration and port detection](internal/PORT_ALLOCATION.md#defining-ports-in-ecosystemconfigcjs)
describes the `PORTS` object and how the Apps page classifies process ports.

## Guidelines for New Apps

1. **Never bind a managed app inside `5553-5569`** — that whole band belongs to PortOS and its extensions, whether or not a given port currently shows a listener. Managed apps start at `5570`. See the warning below for why a collision here does not announce itself.
2. **Check Available Ports**: Use PortOS apps list to see which ports are in use
3. **Pick a Contiguous Range**: Choose a starting port and allocate contiguously
4. **Define PORTS Object**: Always define ports in a top-level `PORTS` constant
5. **Avoid Common Ports**: Stay away from well-known ports (80, 443, 3000, 8080, etc.)

## Recommended Port Ranges

| Range | Purpose |
|-------|---------|
| 5553-5561 | PortOS core services (includes the `:5553` loopback mirror and the `portos-db` Docker container on `:5561`) |
| 5562-5569 | Reserved for PortOS extensions. Assigned: 5562 whisper, 5563 Eidoverse bridge (on demand), 5564 slotstream (on demand), 5565 Tailcat ingress (on demand), 5566 jev scorer (on demand), 5568 llama-server, 5569 realtime voice sidecar (on demand). Unassigned but still reserved: 5567 |
| 5570-5599 | User applications — **put managed apps here**. App scaffolding and the PM2 Standardizer allocate from this band, overflowing just past 5599 when it is full |
| 6000 and other browser-blocked ports | Never allocated. Chrome and Firefox refuse to connect to the WHATWG Fetch "bad ports" (`ERR_UNSAFE_PORT`; 6000 is X11), so a managed app there has no reachable UI. |

> **A collision inside `5553-5569` is silent, not loud.** The natural assumption is
> that a second listener on a taken port fails with `EADDRINUSE`, so an accidental
> overlap would announce itself. It does not. A wildcard bind (`0.0.0.0`) does **not**
> collide with an existing address-specific bind (`127.0.0.1`, a Tailscale address) —
> macOS and the BSDs accept both, and the *specific* bind then wins every connection.
> Two processes each believe they own the port; one of them quietly receives nothing.
>
> This is not hypothetical. A managed app bound `127.0.0.1:5563` and the Tailscale
> address explicitly, while PortOS's Eidoverse bridge bound the wildcard. Both started
> without an error, PortOS logged `🌐 Eidoverse host listening`, and the Eidoverse page
> served the other app's admin UI. Nothing in either process reported a problem.
>
> The on-demand ports (5563, 5564, 5566, 5568, 5569) are the easiest to get wrong, because they are free
> at boot and only bind once a user opens the relevant page — so a port scan taken at
> install time shows them available. Treat the whole band as taken regardless.
>
> The Eidoverse bridge probes `127.0.0.1:<port>` before binding and
> fails with `EIDOVERSE_HOST_PORT_CONFLICT` (409) rather than serving into the void.
> That guard covers the Eidoverse bridge only — it is not a general defence, which is
> why the range rule above still matters.

PostgreSQL in native mode listens on the system default `:5432`, outside these ranges. Several local
and dedicated-host runtimes also sit outside them: MTPLX on `:8000` (its upstream default) with
managed Splash (`:8001`), mkserve (`:8002`), oMLX (`:8003`) and operator-started Rapid-MLX (`:8005`) beside it; the vLLM Qwen3.8-27B container on
`:18020` (`syv-ai/qwen38-27b-rtx3090`'s own compose file); the SGLang Qwen3.8-27B container on
`:18021` (PortOS's own choice rather than SGLang's `:30000` default); and the authenticated
Fleet LLM host on `:18022`.

## Viewing Port Usage

The PortOS apps list (returned by `GET /api/apps`) shows registered PM2 processes and their mapped ports:
- Single port: `process-name:5555`
- Multiple ports: `process-name (cdp:5556,health:5557)`

For PortOS, `GET /api/apps` lists its managed PM2 processes (`portos-server`, `portos-cos`, `portos-autofixer`, `portos-browser` for the default PortOS app). Development-only `portos-ui` is not an expected production process. Infrastructure dependencies like `portos-db` (Docker container on port 5561, managed via Docker Compose) are not PM2 processes and do not appear in `GET /api/apps`.

From the install directory, use the API helper to get detailed port information for registered PM2 processes. It selects the local HTTP listener or HTTPS loopback mirror and uses `PORTOS_API_TOKEN` or the configured [agent API key](./AGENT_API_KEY.md):

```bash
node scripts/portos-api.js get /api/apps | jq '.[].processes'
```
