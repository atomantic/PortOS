/**
 * Parent-side Walzer score validation and permissive sound allowlist (#22108).
 *
 * The compile iframe executes untrusted song JavaScript and returns a plain
 * JSON `CompileResult`. Before the parent `Player` ever touches that score,
 * `validateWalzerScore()` enforces:
 *   - structural validity via `walzerjs`'s `validateScore`
 *   - no `samples(...)` calls, remote sample URLs, or sample manifests
 *   - no Dirt-Samples, drum-machines pack, or unloaded remote packs
 *   - every referenced sample asset is bundled in the pinned `walzerjs`
 *     permissive catalog (CC0-1.0, Unlicense, MIT)
 *   - no unknown sounds or missing banks
 *
 * Never throws into the page: every failure returns `{ ok: false, error, line }`.
 */

import { validateScore } from 'walzerjs';
import {
  WALZER_BUNDLED_BY_FILE,
  WALZER_PERMISSIVE_LICENSES,
} from '../../../../server/lib/walzerSampleCatalog.js';

const PERMISSIVE_LICENSE_SET = new Set(WALZER_PERMISSIVE_LICENSES);
const BUNDLED_URL_RE = /^audio\/([A-Za-z0-9._-]+\.(?:flac|wav))$/;
const DISALLOWED_ASSET_PREFIX_RE = /^(?:dirt|tdm|ext|smp\d*)\//i;
const DIRT_RE = /dirt[-_]?samples/i;
const DRUM_MACHINES_RE = /tidal[-_]?drum[-_]?machines/i;
const UNKNOWN_SOUND_RE = /^Unknown sound "([^"]+)"/;
const MISSING_BANK_SOUND_RE = /^The bank has no sound "([^"]+)"/;

/** Convert a 0-based character offset in `source` into a 1-based line number. */
export function offsetToLine(source, offset) {
  if (typeof source !== 'string' || !Number.isInteger(offset) || offset < 0) return null;
  const clamped = Math.min(offset, source.length);
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const findTokenLine = (source, token) => {
  if (typeof source !== 'string' || !token) return null;
  const idx = source.indexOf(token);
  return idx >= 0 ? offsetToLine(source, idx) : null;
};

const lineForEvent = (locations, eventIndex, source) => {
  if (!Array.isArray(locations) || eventIndex < 0) return null;
  const spans = locations[eventIndex];
  if (!Array.isArray(spans) || spans.length === 0) return null;
  const start = spans[0]?.start;
  return offsetToLine(source, start);
};

const lineForAssetId = (score, locations, assetId, source) => {
  const events = Array.isArray(score?.events) ? score.events : [];
  const idx = events.findIndex((ev) => ev?.src?.sample === assetId);
  return idx >= 0 ? lineForEvent(locations, idx, source) : null;
};

const withLinePrefix = (message, line) => (
  Number.isInteger(line) && line > 0 && !/\bline\s*:?\s*\d+\b/i.test(message)
    ? `Line ${line}: ${message}`
    : message
);

const reject = (message, line = null) => ({
  ok: false,
  error: withLinePrefix(message, line),
  line: Number.isInteger(line) && line > 0 ? line : null,
});

const describeOptInPack = (pack) => {
  if (pack === 'dirt') return 'Dirt-Samples';
  if (pack === 'machines') return 'the drum-machine pack';
  return String(pack || 'an unlicensed pack');
};

/**
 * Validate a compiled Walzer result against the pinned permissive allowlist.
 * Never throws; returns `{ ok: true, score, sources, deferred, requiredFiles }`
 * or `{ ok: false, error, line }`.
 */
export function validateWalzerScore(compiled, source = '') {
  try {
    if (!compiled || typeof compiled !== 'object') {
      return reject('The compiler returned an empty score.');
    }
    const {
      score,
      sources,
      deferred,
      warnings,
      locations,
      needs,
      needsMaps,
      needsOptIn,
      programSamples,
    } = compiled;

    if (!score || typeof score !== 'object') {
      return reject('The compiled Walzer score is missing.');
    }

    // 1. Reject any `samples(...)` declaration (URLs, GitHub repos, custom maps).
    if (Array.isArray(programSamples) && programSamples.length > 0) {
      const sampleLine = findTokenLine(source, 'samples(');
      for (const entry of programSamples) {
        const ref = String(entry?.spec || entry?.manifest || '');
        if (DIRT_RE.test(ref)) {
          return reject('Dirt-Samples is not allowed. Use Walzer\'s bundled permissive sounds instead.', sampleLine);
        }
        if (DRUM_MACHINES_RE.test(ref)) {
          return reject('The drum-machine pack is not allowed. Use Walzer\'s bundled permissive sounds instead.', sampleLine);
        }
      }
      return reject('External sample URLs and samples() calls are not allowed. Use Walzer\'s bundled permissive sounds instead.', sampleLine);
    }

    // 2. Reject any remote sample manifest requests.
    if (Array.isArray(needsMaps) && needsMaps.length > 0) {
      const line = findTokenLine(source, 'samples(');
      return reject(`Remote sample manifests are not allowed (${needsMaps[0]}).`, line);
    }

    // 3. Reject any opt-in unlicensed pack references (Dirt-Samples, drum-machines).
    if (Array.isArray(needsOptIn) && needsOptIn.length > 0) {
      const names = [...new Set(needsOptIn.map(describeOptInPack))].join(' and ');
      return reject(`${names} is not allowed. Use only Walzer's bundled permissive sounds (CC0, Unlicense, MIT).`);
    }

    // 4. Validate every asset source against the pinned bundled permissive catalog.
    const rawSources = sources && typeof sources === 'object' && !Array.isArray(sources) ? sources : {};
    const validatedSources = {};
    const requiredFiles = new Set();

    for (const [assetId, src] of Object.entries(rawSources)) {
      const line = lineForAssetId(score, locations, assetId, source);
      if (!src || typeof src !== 'object') {
        return reject(`Invalid sample source for "${assetId}".`, line);
      }
      if (DISALLOWED_ASSET_PREFIX_RE.test(assetId)) {
        return reject(`Sound "${assetId}" is outside Walzer's bundled permissive set.`, line);
      }
      if (Array.isArray(src.manifests) && src.manifests.length > 0) {
        return reject(`Remote sample manifest for "${assetId}" is not allowed.`, line);
      }
      if (typeof src.url === 'string' && /^https?:\/\/|^\/\//i.test(src.url)) {
        return reject(`Remote sample URL for "${assetId}" is not allowed.`, line);
      }
      if (src.bundled !== true) {
        return reject(`Sample "${assetId}" is not in Walzer's bundled permissive set.`, line);
      }
      const match = typeof src.url === 'string' ? src.url.match(BUNDLED_URL_RE) : null;
      if (!match) {
        return reject(`Sample "${assetId}" has an invalid bundled path.`, line);
      }
      const file = match[1];
      const catalogEntry = WALZER_BUNDLED_BY_FILE[file];
      if (!catalogEntry) {
        return reject(`Sample "${assetId}" (${file}) is not in the pinned permissive allowlist.`, line);
      }
      if (!PERMISSIVE_LICENSE_SET.has(src.license) || !PERMISSIVE_LICENSE_SET.has(catalogEntry.license)) {
        return reject(`Sample "${assetId}" license "${src.license || 'unknown'}" is outside the permissive set (CC0, Unlicense, MIT).`, line);
      }
      validatedSources[assetId] = src;
      requiredFiles.add(file);
    }

    // 5. Reject unknown sounds, missing banks, or unloaded remote packs.
    const warningList = Array.isArray(warnings) ? warnings : [];
    const needsList = Array.isArray(needs) ? needs : [];
    const mentionsOptIn = needsList.includes('dirt') || needsList.includes('machines');

    for (const warning of warningList) {
      const text = String(warning || '');
      const unknownMatch = text.match(UNKNOWN_SOUND_RE);
      if (unknownMatch) {
        const soundName = unknownMatch[1];
        const line = findTokenLine(source, soundName);
        const suffix = mentionsOptIn
          ? ' Dirt-Samples, the drum-machine pack, and remote packs are not allowed.'
          : '';
        return reject(`Sound "${soundName}" is not in Walzer's bundled permissive set.${suffix}`, line);
      }
      const bankMatch = text.match(MISSING_BANK_SOUND_RE);
      if (bankMatch) {
        const soundName = bankMatch[1];
        const bankToken = soundName.split('_')[0];
        const line = findTokenLine(source, bankToken) ?? findTokenLine(source, '.bank(');
        return reject(`Drum-machine or external bank sound "${soundName}" is not in Walzer's bundled permissive set.`, line);
      }
    }

    if (needsList.length > 0) {
      const names = needsList.map(describeOptInPack).join(', ');
      return reject(`This song requires non-bundled sample packs (${names}), which are not allowed.`);
    }

    // 6. Verify every sample referenced by events or orbits exists in validatedSources.
    const events = Array.isArray(score.events) ? score.events : [];
    for (let i = 0; i < events.length; i += 1) {
      const sampleId = events[i]?.src?.sample;
      if (sampleId !== undefined && !Object.hasOwn(validatedSources, sampleId)) {
        return reject(`Event references unapproved sample "${sampleId}".`, lineForEvent(locations, i, source));
      }
    }

    const orbits = Array.isArray(score.orbits) ? score.orbits : [];
    for (const orbit of orbits) {
      if (orbit?.ir !== undefined && !Object.hasOwn(validatedSources, orbit.ir)) {
        return reject(`Orbit references unapproved impulse response "${orbit.ir}".`);
      }
    }

    if (score.assets && typeof score.assets === 'object') {
      for (const assetId of Object.keys(score.assets)) {
        if (!Object.hasOwn(validatedSources, assetId)) {
          return reject(`Inline score asset "${assetId}" is not in the permissive allowlist.`);
        }
      }
    }

    // 7. Run walzerjs's own structural validator last.
    const issues = validateScore(score);
    if (Array.isArray(issues) && issues.length > 0) {
      return reject(`Invalid Walzer score: ${issues[0]}`);
    }

    return {
      ok: true,
      score,
      sources: validatedSources,
      deferred: Array.isArray(deferred) ? deferred : [],
      requiredFiles: [...requiredFiles],
    };
  } catch (err) {
    return reject(String(err?.message || err || 'Could not validate Walzer score.'));
  }
}
