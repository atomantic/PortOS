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
  ├── browser-live:* socket events → browser/liveView.js
  │     ├── Screencast of one tab → CDP debug endpoint (5556)
  │     └── Mouse, keys, text and navigation → browser/liveInput.js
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

## Live tab view

**View** on an open page shows a live picture of that tab at `/browser/live/:targetId`. The address works after a reload for as long as the tab stays open. A closed or unknown tab shows a message and a link back to the list. The view only shows the tab until you [take control of it](#control-a-tab).

Opening the view brings the tab to the front inside PortOS Browser, because Chrome sends no picture for a hidden tab. Automation that depends on the front tab may be affected. If another tab is brought to the front later, the view pauses and offers **Show this tab**. It works with headless mode on or off.

- **Access.** Every `browser-live:*` event except `close` needs [host control](../API.md#security-model), like the shell. PortOS checks it again before each picture and once a second, so an expired or revoked session ends the view.
- **Privacy.** The CDP port stays on loopback. Pictures go only to the page that asked. They are never saved, logged or sent to a model.
- **Slow connections.** One picture is on its way at a time and only the newest one waits. Chrome continues after the page has taken a picture, so a slow connection lowers the rate instead of building a queue.
- **Limits.** PortOS keeps three live views open. A fourth ends the oldest. Each connection has one view.
- **Ending.** Pictures stop while the PortOS page is hidden. Leaving the page, losing the connection, closing the tab or stopping the browser ends the view and its CDP session.

### Control a tab

**Control this tab** lets you click, scroll and type in the tab from any device, for example to sign in to a site without going to the computer that runs PortOS. Input is off until you press it, and **Stop controlling** turns it off again.

- **Mouse and keyboard.** They act in the tab while the picture has the focus ring. Escape and shortcuts such as Ctrl+A go to the tab, and PortOS shortcuts stay quiet. Shift+Tab returns to the PortOS controls.
- **Touch.** Tap to click, swipe to scroll and pinch to enlarge the picture. There is no drag or right click by touch.
- **Keyboard** opens the keyboard of a phone. It sends each word once the phone commits it, so accents, autocorrect and composed characters arrive complete.
- **Paste text** sends text from a box. Ctrl+V or ⌘V opens that box. PortOS never reads your clipboard by itself. Copy and cut in the tab use the clipboard of the computer that runs PortOS.
- **Back**, **Forward**, **Reload** and the address field act in the same tab. An address passes the checks of `POST /api/browser/navigate`: only http and https, no loopback, link-local or cloud-metadata host, and every connection is checked while the page loads. If a connection is refused, PortOS replaces the page with a blank one. Use the LAN address of this computer for a local app.

One viewer controls a tab at a time. Another viewer sees that and can press **Take over control**; the first one is told. Stopping, a takeover, a lost connection, a hidden PortOS page, a navigation and a closed tab all let go of every held mouse button and key. A mouse button is let go outside the page, so a lost connection never completes a click. After a lost connection you press **Control this tab** again.

Every event needs current host control and the current grant of this tab. PortOS checks both before each event reaches Chrome. The log says that control started and ended, never what was typed, where you clicked or which address you opened. One batch of at most 64 events is on its way at a time; on a slow connection, moves and scrolls are merged, and presses and releases are kept.

The page does not react while it shows a message box (`alert`, `confirm`) of its own. That box can only be answered on the computer that runs PortOS Browser. The live view says so, and drops new presses until the page reacts again.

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
2. Choose **View** on an open page to [watch that tab](#live-tab-view) from any device.
3. To sign in to a site, choose **View**, then [**Control this tab**](#control-a-tab), or use the browser window on the computer that runs PortOS. Sign-ins stay in the browser profile across restarts.
4. **Config** sets headless mode, the Chrome binary and, on macOS, the app bundle. Save, then restart the browser to apply a change.

The settings are stored in `data/browser-config.json`. The CDP port, CDP host and health port are read-only on a normal install, because the browser process takes them from `PORTS` in `ecosystem.config.cjs`. They can be edited only on an isolated server without shared sidecars, which uses the saved values for its own CDP listener.

## Connecting External Scripts

```javascript
import { chromium } from 'playwright';

const browser = await chromium.connectOverCDP('http://127.0.0.1:5556');
const context = browser.contexts()[0];
const page = await context.newPage();
await page.goto('https://example.com');
```
