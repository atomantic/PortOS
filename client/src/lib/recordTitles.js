// Browser-local store of record display names keyed by route path (`/mood-boards/<id>`).
// Detail pages publish through `useRecordTitle`; the sidebar and the tab title read.
// Never leaves this browser: no server write, no federation.
//
// External-store shape so the sidebar and `useDocumentTitle` re-render when a page
// publishes a name in the same tab; a changed raw string (another tab, a reset) is
// re-parsed on the next read.
import { RECENT_KEY, PINNED_KEY, RECORD_TITLES_KEY, pruneRecordTitles } from './navWorkingSet.js';
import { safeReadJsonStorage, safeReadStorage, safeWriteStorage } from './safeStorage.js';

const listeners = new Set();
let snapshot = {};
let snapshotRaw = null;

const sanitize = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([path, title]) =>
    path.startsWith('/') && typeof title === 'string' && title.trim()));
};

export const getRecordTitles = () => {
  const raw = safeReadStorage(RECORD_TITLES_KEY);
  if (raw !== snapshotRaw) {
    snapshotRaw = raw;
    snapshot = sanitize(safeReadJsonStorage(RECORD_TITLES_KEY, {}));
  }
  return snapshot;
};

export const subscribeRecordTitles = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const commit = (next) => {
  const raw = JSON.stringify(next);
  safeWriteStorage(RECORD_TITLES_KEY, raw);
  snapshot = next;
  snapshotRaw = raw;
  listeners.forEach((listener) => listener());
};

const readPaths = (key) => {
  const parsed = safeReadJsonStorage(key, []);
  return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
};

// Drop titles for paths in neither Recent nor Pinned.
export const pruneStoredRecordTitles = (keepPaths) => {
  const current = getRecordTitles();
  const next = pruneRecordTitles(current, keepPaths);
  if (next !== current) commit(next);
};

export const setRecordTitle = (path, title) => {
  const name = typeof title === 'string' ? title.trim() : '';
  if (!name || typeof path !== 'string' || !path.startsWith('/')) return;
  const current = getRecordTitles();
  if (current[path] === name) return;
  commit(pruneRecordTitles(
    { ...current, [path]: name },
    [path, ...readPaths(RECENT_KEY), ...readPaths(PINNED_KEY)],
  ));
};
