/**
 * `agentResumeMessage(result, messages, fallback)` — the toast wording for a CoS agent resume/relaunch
 * result. `resumePins(opened, chosen)` — the provider/model/effort part of the request.
 *
 * The server answers with a `mode` (what it did to the task) plus `spawned`/`spawnHold` (whether it
 * also STARTED it — a resumed task is force-spawned when a slot is free, and `spawnHold` names the
 * refusal when it isn't). `messages` is keyed by mode as `{ queued, running? }`; a mode with no
 * `running` variant is one that deliberately queues nothing, so it can never be reported as started.
 * Shared by the Resume dialog (`cos/tabs/AgentsTab.jsx`) and `cos/tabs/RelaunchAgentModal.jsx` so
 * neither can say "queued" for a run that already started, or omit the reason it didn't.
 */

/**
 * Toast wording for a resume/relaunch result, shared by the two dialogs that
 * dispatch one — Resume (`cos/tabs/AgentsTab.jsx`) and Relaunch
 * (`cos/tabs/RelaunchAgentModal.jsx`).
 *
 * The server (`resumeAgent` in `server/services/agent/agentManagement.js`) answers with a
 * `mode` naming what it did to the task, plus `spawned` / `spawnHold` saying
 * whether it also STARTED it: a resumed task is force-spawned when an agent slot is
 * free, so `requeued` usually means running, not waiting. Two ways to get that
 * wrong, and both surfaces can get them wrong identically — hence one helper:
 * saying "queued" for a run that already started reads as the click not having
 * taken, and saying "queued" with no reason sends the user hunting the task list
 * for why it didn't start.
 *
 * `messages` is keyed by mode, each entry `{ queued, running? }`. A mode with no
 * `running` variant is one that deliberately queues NOTHING (`already-active`,
 * `superseded`), so it can never be reported as started. `fallback` covers a mode
 * this build has no wording for — an unmapped mode must never fall through to a
 * message claiming work was queued.
 */
export function agentResumeMessage(result, messages, fallback) {
  const entry = messages[result?.mode];
  const base = (result?.spawned && entry?.running) || entry?.queued || fallback;
  return result?.spawnHold ? `${base} — ${result.spawnHold}` : base;
}

const PIN_KEYS = ['provider', 'model', 'effort'];

/**
 * The provider/model/effort part of a resume or relaunch request. The server keeps a
 * pin that is absent and clears one that is `null`, so a field the user set back to
 * the default is sent as `null`. A field that was blank when the dialog opened stays
 * absent: the dialog may not have been able to read the pin.
 */
export function resumePins(opened, chosen) {
  return Object.fromEntries(PIN_KEYS.map(key => [key, chosen[key] || (opened[key] ? null : undefined)]));
}
