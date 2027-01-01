# App Wizard

Register an existing project with **Add App** at `/apps/create`. Enter its Project Directory and PortOS detects project details from its files and configuration, including package or project settings, PM2 config, README and icon. Review App Configuration (name, description, icon, UI / Dev UI / API ports, start commands, update command, build command and PM2 process names), then add the app. Standardizing to PM2 is an optional separate step.

Create a new project with **Templates** at `/templates`. Pick a template, enter the App Name and Target Directory, then choose Create. The new app appears on Apps, where you can start it.

## Keep an app's own runtime

After registering an existing app, open **Edit App → Commands → Runtime control** and choose **Use the app’s own commands**. The choice is stored in that PortOS instance. It does not generate an ecosystem file, change app ports, copy a TLS helper, or make the app depend on PortOS. Do not use PM2 standardization for this path.

Enter the foreground management commands your app already uses, not a long-running server command. The command should return after delegating to its own supervisor. Examples:

| Existing supervisor | Start | Stop | Restart |
|---|---|---|---|
| Package scripts backed by the app's own supervisor | `npm start` | `npm stop` | `npm restart` |
| Docker Compose | `docker compose up -d web` | `docker compose stop web` | `docker compose restart web` |
| systemd user service | `systemctl --user start example.service` | `systemctl --user stop example.service` | `systemctl --user restart example.service` |

Point **Local status port** at the app's existing listener on loopback. PortOS checks for a TCP connection on IPv4 and IPv6 loopback, without sending an HTTP request. This is not an HTTP health check or proof of process identity; choose a port belonging only to the app. For a macOS user service, the same adapter can call a named `launchctl` service. This mode needs a listener, so it is not a replacement for portless desktop app controls.

**Launch URL** can be set to the app's existing HTTP(S) address. Launch opens it directly, without the PortOS URL as a referrer. The app keeps its existing TLS, authentication, deployment, and standalone startup instructions. Logs stay with its own supervisor.

Use an optional **Update Command** for the app's normal dependency, build, or image workflow. PortOS pulls first, runs only this explicit command, and returns the app to running only if it was running before the update. An app that was stopped is not started. The update command should not start a stopped app on its own. Use an existing package script or service configuration for app-specific variables; PortOS does not pass its server secrets, application port, or PM2 namespace to these commands.

## Update a managed app

**Update app** fetches the configured `portos.runtimeBranch` or origin's default branch. PortOS attempts a fast-forward first, then a rebase with autostash. Commit work to create a recovery point and preserve untracked files separately before updating. Submodule updates follow the revisions pinned by the parent repository. Branch, pull, or autostash conflicts stop the update before its lifecycle commands and restart. Review the reported conflict and any Chief of Staff resolution task before retrying.

After a successful pull, PortOS runs the first available lifecycle in this order.

1. **Update Command** in **Apps → Edit → Commands**.
2. The package script `portos:update` for Node or Bun apps.
3. The repository's executable `update.sh` or Windows `update.ps1`.

Use that lifecycle to install dependencies, run migrations, or build the app. PortOS restarts only the app's configured PM2 processes that were running before the update; stopped apps stay stopped. For the PortOS app itself, its conventional script follows the [detached self-update flow](../SELF_UPDATE.md#every-portos-update-goes-through-the-detached-launcher).

## API Endpoints

| Route | Description |
|-------|-------------|
| POST /api/apps | Register existing app |
| POST /api/scaffold | Create new app from template |
| GET /api/scaffold/templates | List available templates |
| GET /api/scaffold/directories | Browse directories for the location picker (host control — operator session, or a local connection when no password is set) |
| POST /api/scaffold/templates/create | Create an app from a template (user-friendly wrapper around POST /api/scaffold) |

`POST /api/scaffold` body: `name`, `template`, `parentDir` (required); `uiPort`, `apiPort` (optional 1–65535; auto-allocated when omitted); `createGitHubRepo` (optional boolean; creates a private repo via `gh`); `githubOrg` (optional GitHub owner for that repo). `POST /api/scaffold/templates/create` takes `templateId`, `name`, `targetPath` plus the same four optional fields, which the Templates page exposes (port inputs only when the template uses that port). A failed `npm install` or `gh repo create` still returns HTTP 200 with a `steps` entry of `status: 'error'`; the Templates page shows those failures in a toast.

The wizard detects an existing repo over the `detect:start` Socket.IO event (`server/sockets/apps.js`, streamed by `server/services/streamingDetect.js`); there is no REST detection or standardization route. Standardizing an app likewise runs over the `app:standardize` and `standardize:start` socket events.

## PortOS standard onboarding (registered web apps)

Open **PortOS standard onboarding** on the app's Overview tab. It inspects a supported local PM2 web process without running repository configuration. If a PM2 ecosystem is missing, the missing-only standardizer creates it without replacing any existing file. Advanced PM2 regeneration remains an explicit separate action.

Private access is opt-in and currently supports a single, literal PM2 configuration for a simple HTTP Node server or Vite with a compatible environment-driven bind and explicit port. Review the app's network and filesystem behavior before enabling. This is a compatibility inspection, not a security audit; recognizable checkout-root file serving, custom proxy configurations, ambiguous listeners, or unsupported launchers require a portable repository change. The app's ordinary loopback default remains unchanged. PortOS verifies its own assigned Tailscale IPv4 address against a local interface and stores the approved plan locally. It never creates public forwarding, enables Funnel, relaxes host validation, or binds all interfaces.

Use the verified MagicDNS hostname (or loopback) for PortOS and the separate private IP for the app. Different ports on the same hostname do not separate browser cookies. Do not sign into PortOS at the app IP. The app's private launch is plain HTTP inside the tailnet; browser features requiring a secure context may need separately configured HTTPS and a separate hostname. A changed Git revision, launcher configuration, or private IP requires a new inspection and approval. Unrelated uncommitted checkout changes must be resolved first. The PM2 registration launches a PortOS-owned local runner that verifies the current saved plan before every child start, including direct PM2 restarts and boot resurrection. Its stored PM2 environment keeps HOST loopback-only; only the validated child receives the private IP. Watch and automatic restart are disabled. Use the managed app's Start or Restart controls. Running is not launch verification: **Verify private launch** attributes the exact socket to the PM2 process tree and checks a credential-free HTTP response without redirects. Unavailable listener evidence leaves the endpoint unverified. **Stop and disable private launch** first revokes the local policy, removes the matching private runtime and its saved PM2 boot entries, verifies that its private listener is gone, and then clears the setting. It preserves unrelated boot entries. App identity, port edits and removal require disable first. If an interrupted startup holds the short local admission gate, retry disable to retire the stale owner.

**Prepare portable pull request** queues a Chief of Staff task in an isolated checkout, targeting the configured repository or, for a verified upstream-managed fork, the explicitly selected fork or canonical upstream. It leaves the PR open for review and excludes local hostnames, IPs, assigned ports, absolute paths, credentials, and deployment settings. It does not commit the existing live checkout or change its runtime.

## Related Features

- [PM2 Configuration](../PM2.md)
- [Port Allocation](../PORTS.md)
- Scaffold templates — `GET /api/scaffold/templates` (`server/routes/scaffold.js`)
