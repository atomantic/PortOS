/**
 * Handles machine-local Brain link fields: `BRAIN_LINK_MACHINE_LOCAL_FIELDS`,
 * `stripLinkMachineLocalFields`, and `mergeIncomingLinkRecord` for sync.
 *
 * `BRAIN_LINK_MACHINE_LOCAL_FIELDS` / `stripLinkMachineLocalFields(record)` /
 * `mergeIncomingLinkRecord(incoming, existing)` — the Brain link fields (`localPath`, clone state,
 * `repoIntake`, scan/study state) that stay on the machine that wrote them: stripped from synced
 * links, kept from the local copy when a peer record lands.
 *
 * `REPO_BOUND_LINK_RESET` / `patchIfUrl(url, patch)` — a URL change resets the fields that describe the old
 * repository; `patchIfUrl` keeps late clone/scan/study results off a link that has moved on.
 */

/**
 * Brain link fields that describe THIS machine's clone and the actions queued
 * against it. They steer local execution (clone retry replays `repoIntake`,
 * scan/pull/study/open-folder act on `localPath`), so a peer must never set them
 * and they are never shipped to one: another machine's clone path is wrong here,
 * and a peer-chosen `repoIntake` would run its instructions in a local agent.
 */
export const BRAIN_LINK_MACHINE_LOCAL_FIELDS = Object.freeze([
  'localPath',
  'cloneStatus',
  'cloneError',
  'cloneInstanceId',
  'cloneInterrupted',
  'cloneAttempt',
  'malwareScan',
  'repoIntake',
  'repoStudy',
]);

/**
 * What a link's machine-local fields become when its URL changes: the clone,
 * scan and study all describe the old repository. `repoIntake` is not listed —
 * it is what the user asked for on the link, and the next clone runs it.
 */
export const REPO_BOUND_LINK_RESET = Object.freeze({
  localPath: null,
  cloneStatus: 'none',
  cloneError: null,
  cloneInstanceId: null,
  cloneInterrupted: false,
  cloneAttempt: null,
  malwareScan: null,
  repoStudy: null,
});

/**
 * `updateLinkWith` updater for a result produced by awaited work on `url`: it
 * writes `patch` only while the link still points there.
 */
export const patchIfUrl = (url, patch) => (fresh) => (fresh.url === url ? patch : null);

/** Copy of a link record without its machine-local fields. Non-link/non-object input is returned unchanged. */
export function stripLinkMachineLocalFields(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const out = { ...record };
  for (const field of BRAIN_LINK_MACHINE_LOCAL_FIELDS) delete out[field];
  return out;
}

/**
 * The record to store when a peer's link `incoming` lands over `existing`: every
 * synced field from the peer, every machine-local field from this machine (or
 * absent when this machine has no live copy). A peer that changed the URL also
 * invalidates the local values that describe the old repository.
 */
export function mergeIncomingLinkRecord(incoming, existing) {
  const merged = stripLinkMachineLocalFields(incoming);
  if (!existing || existing._deleted) return merged;
  for (const field of BRAIN_LINK_MACHINE_LOCAL_FIELDS) {
    if (!(field in existing)) continue;
    merged[field] = existing.url !== merged.url && field in REPO_BOUND_LINK_RESET
      ? REPO_BOUND_LINK_RESET[field]
      : existing[field];
  }
  return merged;
}
