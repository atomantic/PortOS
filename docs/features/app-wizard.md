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

## Related Features

- [PM2 Configuration](../PM2.md)
- [Port Allocation](../PORTS.md)
- Scaffold templates — `GET /api/scaffold/templates` (`server/routes/scaffold.js`)
