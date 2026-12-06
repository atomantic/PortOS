/**
 * Version helpers: `compareSemver` ordering, `crossesMajorVersion` for major steps, and `hasBreakingChangeMarker` for commits that make a release major.
 *
 * `compareSemver` is shared by the self-update checker (`updateChecker.js`) and the local-LLM Ollama update
 * detector (`localLlm.js`); its inputs must be `v`-stripped. The major-step and marker helpers serve the
 * automatic-update gate (`autoUpdateScheduler.js`).
 */

/**
 * Compare two semver strings. Returns:
 *  -1 if a < b, 0 if equal, 1 if a > b
 *
 * Handles the three-segment core plus pre-release precedence (`1.0.0` >
 * `1.0.0-rc.1`, numeric pre-release identifiers sort before string ones) and
 * ignores build metadata (`+build`). Inputs must NOT carry a leading `v` — strip
 * it at the call site (a `v` makes the leading numeric segment NaN→0).
 */
export function compareSemver(a, b) {
  const extractParts = (v) => {
    const noBuild = v.split('+')[0];
    const hyphenIdx = noBuild.indexOf('-');
    const core = hyphenIdx === -1 ? noBuild : noBuild.slice(0, hyphenIdx);
    const pre = hyphenIdx === -1 ? null : noBuild.slice(hyphenIdx + 1);
    return { nums: core.split('.').map(Number), pre: pre || null };
  };
  const comparePreRelease = (preA, preB) => {
    const segsA = preA.split('.');
    const segsB = preB.split('.');
    const len = Math.max(segsA.length, segsB.length);
    for (let i = 0; i < len; i++) {
      if (i >= segsA.length) return -1; // fewer segments = lower precedence
      if (i >= segsB.length) return 1;
      const numA = /^\d+$/.test(segsA[i]) ? Number(segsA[i]) : null;
      const numB = /^\d+$/.test(segsB[i]) ? Number(segsB[i]) : null;
      // Numeric identifiers sort before string identifiers
      if (numA !== null && numB !== null) {
        if (numA < numB) return -1;
        if (numA > numB) return 1;
      } else if (numA !== null) {
        return -1;
      } else if (numB !== null) {
        return 1;
      } else {
        if (segsA[i] < segsB[i]) return -1;
        if (segsA[i] > segsB[i]) return 1;
      }
    }
    return 0;
  };
  const pa = extractParts(a);
  const pb = extractParts(b);
  for (let i = 0; i < 3; i++) {
    const na = pa.nums[i] || 0;
    const nb = pb.nums[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  // Equal core versions: no pre-release > pre-release (1.0.0 > 1.0.0-rc.1)
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre && pb.pre) return comparePreRelease(pa.pre, pb.pre);
  return 0;
}

/** The major component of a `v`-optional semver string, or null when it is not one. */
export function semverMajor(version) {
  const match = typeof version === 'string' ? /^v?(\d+)\.\d+\.\d+/.exec(version.trim()) : null;
  return match ? Number(match[1]) : null;
}

/**
 * Whether moving from `fromVersion` to `toVersion` crosses a major version.
 * Null when either version is unreadable, so a caller can refuse rather than guess.
 */
export function crossesMajorVersion(fromVersion, toVersion) {
  const from = semverMajor(fromVersion);
  const to = semverMajor(toVersion);
  return from === null || to === null ? null : to > from;
}

// The conventional markers `/do:release` reads to choose a major bump, so the
// automatic-update gate (`autoUpdateScheduler.js`) and the version number agree
// on what is breaking.
const MARKER_SUBJECT = /^[a-z]+(?:\([^)]*\))?!(?:\([^)]*\))?:/i;
const MARKER_FOOTER = /^BREAKING[ -]CHANGE:/m;

/** True when a full commit message (subject and body) marks a breaking change. */
export function hasBreakingChangeMarker(message) {
  if (typeof message !== 'string') return false;
  const subject = message.trimStart().split('\n', 1)[0];
  return /^breaking:/i.test(subject) || MARKER_SUBJECT.test(subject) || MARKER_FOOTER.test(message);
}
