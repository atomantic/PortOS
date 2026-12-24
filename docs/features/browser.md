# Browser Management

Manage the browser that PortOS uses for sites you sign in to, web automation and Chief of Staff tasks. The page is **Dev Tools → Browser**.

## Architecture

The browser runs as a separate PM2 process (`portos-browser`) that launches Chrome, or another Chromium-based browser you choose, with the Chrome DevTools Protocol (CDP) enabled. PortOS talks to it through an HTTP health check and the CDP endpoint.

```
PortOS Server (5555)
  ├── /api/browser routes → browserService.js
  │     ├── Health check → portos-browser health endpoint (5557)
  │     ├── CDP pages → CDP debug endpoint (5556)
  │     └── PM2 commands → pm2 start/stop/restart portos-browser
  └── Browser Page UI → /browser
        └── Updates when the server reports a change

portos-browser (PM2 process)
  ├── Chrome with --remote-debugging-port=5556
  └── Health server on port 5557
```

## Ports

Defined in `ecosystem.config.cjs` (`PORTS`); see [ports](../PORTS.md).

| Port | Purpose |
|------|---------|
| 5556 | Chrome DevTools Protocol (CDP) |
| 5557 | Browser health check endpoint |

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/browser` | Full combined status |
| GET | `/api/browser/config` | Get browser configuration |
| PUT | `/api/browser/config` | Update browser configuration |
| POST | `/api/browser/launch` | Start browser via PM2 |
| POST | `/api/browser/stop` | Stop browser via PM2 |
| GET | `/api/browser/update-preflight` | What a restart would interrupt |
| POST | `/api/browser/restart` | Restart browser via PM2 |
| POST | `/api/browser/navigate` | Open a URL in a new tab |
| GET | `/api/browser/health` | Quick health check |
| GET | `/api/browser/logs` | Recent PM2 logs |
| GET, DELETE | `/api/browser/downloads/:name` | Save a downloaded file to your device, or delete it |

## Security

Browser management relies on PortOS's network-level access control (see [Security Model](../API.md#security-model)). The `cdpHost` config is restricted to localhost values (`127.0.0.1`, `localhost`, `::1`) to prevent SSRF via CDP endpoint redirection. Do not expose the PortOS server to untrusted networks.

## Model-blind website-login fill

The `browser.vault.fill` agent tool types a saved [Privacy Vault website login](./privacy-center.md#website-logins) into one managed-browser tab without the caller ever seeing it. `fields` defaults to `identifier` and `password`; request `totp` on the 2FA step for the current code. The response is metadata only, for example `{ ok, origin, filledFields, identifierFilled, totpFilled, submitted: false }`, and the form is never submitted.

The fill fails closed:

- The browser-reported top-frame origin must exactly equal one of the login's origins, both before anything is decrypted and after a short settle window, and the document must be the same one throughout.
- Page scripts run in a CDP isolated world, so a page can't spoof its origin by patching DOM prototypes. Each value write re-checks the live origin in the same task.
- Fields are found only in the verified top document, including open shadow roots. A form in an iframe isn't found, so it can't be filled.
- A main-frame load or navigation, a reverted value, or a missing field refuses the fill (`ORIGIN_MISMATCH`, `NAVIGATED_DURING_FILL`, `VALUE_NOT_RETAINED`, `FIELD_NOT_FOUND`).

The identifier is typed with `Input.insertText`, which framework-controlled forms accept. The password and code are set through the native value setter plus `input`/`change` events, never sent as page-wide keystrokes. The password and generated code are registered with the ephemeral secret scrubber (`server/lib/secretText.js`), so PortOS tool results, prompt scrubbing and DOM reads redact them later.

A script attached directly to the CDP port can still read the DOM; that is host-level access outside PortOS. The fill is gated like every host-control write, and agents additionally need the default-off **website login fill** grant (see [Agent Tools](./agent-context.md#semantic-action-grants)).

## Use the page

1. Choose **Launch**. The page shows the connection, the open pages and the process.
2. To sign in to a site, open it in the browser window. If **Headless mode** is on, turn it off in **Config** and restart first. Sign-ins stay in the browser profile across restarts.
3. **Config** sets headless mode, the Chrome binary and, on macOS, the app bundle. Save, then restart the browser to apply a change.

The settings are stored in `data/browser-config.json`. The CDP port, CDP host and health port are read-only on a normal install, because the browser process takes them from `PORTS` in `ecosystem.config.cjs`. They can be edited only on an isolated server without shared sidecars, which uses the saved values for its own CDP listener.

## Connecting External Scripts

```javascript
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:5556');
const context = browser.contexts()[0];
const page = await context.newPage();
await page.goto('https://example.com');
```
