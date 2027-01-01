/**
 * Disk readers and gallery-event builders shared by the Grok and Antigravity
 * usage repairs: fault logging, JSON/dir reads, gallery sidecar collection and
 * provider-id lookup from providers.json.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { familyForProvider } from '../../lib/provider/providerFamilies.js';
import { todayInTimezone } from '../../lib/timezone.js';

// Node's filesystem errors put the absolute path in `message`. Log `code` for
// those so a home directory never lands in the process log. A parse failure
// has no code; its message does not include a path.
export const faultLabel = (err) => {
  if (err?.code) return String(err.code);
  return String(err?.message || err?.name || 'error').replace(/[\r\n]+/g, ' ');
};

export const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ');

/** The ledger day of an instant (ms or ISO) in the configured timezone, or null when it is unreadable. */
export function usageDayAt(at, timezone) {
  const ms = typeof at === 'number' ? at : Date.parse(at || '');
  return Number.isFinite(ms) ? todayInTimezone(timezone, new Date(ms)) : null;
}

/**
 * Read JSON, or `fallback` when the file is missing.
 *
 * A present-but-unreadable file is also `fallback`: gallery sidecars, video
 * history, the scan watermark and provider config are per-entry inputs, and
 * one bad file must not abort the repair. `scope` prefixes the warning.
 */
export async function readJson(path, fallback, { label = 'file', scope = 'Usage repair' } = {}) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    console.warn(`⚠️ gallery usage: ${scope} skipped unreadable ${label} (${faultLabel(err)})`);
    return fallback;
  }
}

/**
 * Entry names in `dir`, or [] when `dir` is missing.
 *
 * `directories` keeps only real directories: Grok writes a flat
 * `prompt_history.jsonl` beside the session-id directories, and opening
 * `<file>/summary.json` throws ENOTDIR (#6218). Any other directory error is
 * skipped too, because one unreadable folder must not abort the repair.
 */
export async function listNames(dir, { directories = false, scope = 'Usage repair' } = {}) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`⚠️ gallery usage: ${scope} skipped a directory (${faultLabel(err)})`);
    }
    return [];
  }
  const wanted = directories ? entries.filter((entry) => entry.isDirectory()) : entries;
  return wanted.map((entry) => entry.name);
}

/**
 * Ledger event for one saved gallery output of `family`. The model is the
 * family's `imageModel`, unless `metaModel` lets the sidecar's own `imageModel`
 * win (Antigravity records the model it actually ran).
 */
export function galleryImageUsageEvent(meta, { family, imageModel, metaModel = false, timezone }) {
  if (!meta || meta.mode !== family || !meta.id) return null;
  const day = usageDayAt(meta.createdAt, timezone);
  if (!day) return null;
  const refs = Array.isArray(meta.referenceImageFilenames) ? meta.referenceImageFilenames.length : 0;
  return {
    id: `gallery:${meta.id}`,
    day,
    model: (metaModel && meta.imageModel) || imageModel,
    images: 1,
    inputImages: (meta.initImageFilename ? 1 : 0) + refs,
    videoSeconds: 0,
    source: 'measured',
  };
}

/** Gallery events from `<dataDir>/images/*.metadata.json`; `toEvent(meta)` builds each one. */
export async function collectGallery(dataDir, { toEvent, label }) {
  const scope = `${label} usage repair`;
  const dir = join(dataDir, 'images');
  const media = [];
  for (const name of await listNames(dir, { scope })) {
    if (!name.endsWith('.metadata.json')) continue;
    try {
      const meta = await readJson(join(dir, name), null, { label: oneLine(name), scope });
      const event = toEvent(meta);
      if (event) media.push(event);
    } catch (err) {
      console.warn(`⚠️ gallery usage: ${scope} skipped gallery file ${oneLine(name)} (${faultLabel(err)})`);
    }
  }
  return media;
}

/** Provider id from the install's providers.json; `fromList` is the recorder's providerIdFromList. */
export async function providerIdFromFile(dataDir, { family, fromList, label }) {
  const stored = await readJson(join(dataDir, 'providers.json'), null, {
    label: 'providers.json', scope: `${label} usage repair`,
  });
  const list = Array.isArray(stored)
    ? stored
    : (Array.isArray(stored?.providers) ? stored.providers : Object.values(stored?.providers || {}));
  const members = list.filter((provider) => provider && familyForProvider(provider) === family);
  return fromList(members.length ? list : []);
}
