# Autofixer

The Autofixer watches the PM2 processes of your registered apps and asks an AI provider to repair one that crashed. By default it only proposes a patch. Your live app stays unchanged until you apply it.

It runs as its own process, `portos-autofixer`, so it keeps working when `portos-server` is down. `autofixer/server.js` is the monitor and `autofixer/ui.js` the dashboard.

## What it does

1. Every 15 minutes it looks for registered processes that PM2 reports as `errored`.
2. It gives the last log lines to the provider selected in **Settings → Autofixer**, which works in an isolated checkout. Only a Claude Code or Codex CLI provider can run a repair.
3. It validates the patch and runs your verify command, if you set one.
4. It stages the patch for review, or applies it if you turned that on.

A process that was just repaired is left alone for 30 minutes, so a failing fix does not loop.

Stopping or restarting the Autofixer cancels any running repair CLI or verification command. The Autofixer records the interrupted repair and gives verification up to 15 seconds to clean up before forcing exit.

## Dashboard

Open **Dev Tools → Autofixer** (port 5560). It lists the processes with their status, streams the logs of the one you select, and can restart or stop it. **History** shows each fix with its patch, and **Apply and restart** or **Discard** for a staged one. Logs and actions need an operator session, or a genuine local connection when no password is set.

## Settings

**Settings → Autofixer** offers **Apply fixes automatically** (off by default) and an optional **Verify command**, run in the isolated checkout before a fix is staged or applied. The command runs in bubblewrap on Linux, or in Docker when **Settings → Features → Docker containment** is on (see [containment](../CONTAINMENT.md)). Without either one the check is refused and the fix is not applied.

Automatic application applies validated patches to the live checkout and restarts the process. **Apply and restart** checks that the patch still applies and rolls it back if the restart fails. **Discard** retires the proposal and keeps its history.

## Stored history

`data/autofixer/index.json` lists the newest 100 fixes. Each has a folder under `data/autofixer/sessions/` with `prompt.txt` (what the provider received), `output.txt` (its reply), `metadata.json` and, when it proposed a change, `fix.patch`.

See [Chief of Staff](./chief-of-staff.md) and [PM2 configuration](../PM2.md).
