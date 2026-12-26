// Guarded localStorage access.
//
// `localStorage` can throw (Safari private mode, blocked storage, disabled cookies) or be entirely
// absent (SSR, sandboxed iframes). These helpers make persistence best-effort so a storage failure
// never crashes a `useState` initializer or a write path — in-memory state stays the source of truth.
// Use these instead of touching `localStorage` inline.

// Returns the stored string, or null on any failure / missing storage. Callers
// distinguish absent (null) from a legitimately-empty value and fall through to
// their own default.
export const safeReadStorage = (key) => {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

// Enumerate keys without letting blocked storage or a sandboxed context throw.
export const safeListStorageKeys = () => {
  try {
    const storage = globalThis.localStorage;
    return storage ? Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(Boolean) : [];
  } catch {
    return [];
  }
};

// Parse a JSON value from storage, returning the caller's fallback for a missing,
// inaccessible, or corrupt entry. Keeps JSON.parse's exception boundary beside
// the storage boundary so feature code never needs its own try/catch.
export const safeReadJsonStorage = (key, fallback = null) => {
  const raw = safeReadStorage(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

// Best-effort write; silently no-ops when storage is unavailable.
export const safeWriteStorage = (key, value) => {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Ignore — the value stays in memory when persistence is unavailable.
  }
};

// Best-effort JSON write. Serialization happens inside the guard because
// JSON.stringify itself throws on circular/BigInt values — a caller that only
// wrapped setItem would still crash on those. Returns true when persisted.
export const safeWriteJsonStorage = (key, value) => {
  try {
    if (!globalThis.localStorage) return false;
    globalThis.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Ignore — the value stays in memory when persistence is unavailable.
    return false;
  }
};

// In-memory fallback for boolean preferences whose `localStorage.setItem` failed
// (blocked storage, Safari private mode, quota exceeded). Cleared as soon as a
// write persists or a cross-tab `storage` event updates the key.
const boolStorageFallback = new Map();

// Read a boolean preference from `localStorage`, falling back to the in-memory
// value recorded when a prior write failed, or `defaultValue` when unset.
// Accepts both `'1'`/`'0'` and `'true'`/`'false'` encodings.
export const safeReadBoolStorage = (key, defaultValue = false) => {
  if (boolStorageFallback.has(key)) return boolStorageFallback.get(key);
  const raw = safeReadStorage(key);
  if (raw === null) return defaultValue;
  return raw === '1' || raw === 'true';
};

// Persist a boolean preference to `localStorage` and keep an in-memory fallback
// when storage is unavailable or rejects the write, so all readers (hooks and
// non-React guards) agree on the effective value.
export const safeWriteBoolStorage = (key, bool, { format = '1' } = {}) => {
  const normalized = !!bool;
  const encoded = format === 'true' ? String(normalized) : (normalized ? '1' : '0');
  try {
    if (!globalThis.localStorage) {
      boolStorageFallback.set(key, normalized);
      return false;
    }
    globalThis.localStorage.setItem(key, encoded);
    boolStorageFallback.delete(key);
    return true;
  } catch {
    boolStorageFallback.set(key, normalized);
    return false;
  }
};

// Clear an in-memory boolean fallback entry (or all entries when `key` is null/omitted).
export const clearBoolStorageFallback = (key = null) => {
  if (key === null) boolStorageFallback.clear();
  else boolStorageFallback.delete(key);
};

// Best-effort remove; silently no-ops when storage is unavailable.
export const safeRemoveStorage = (key) => {
  boolStorageFallback.delete(key);
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Ignore — nothing persisted to remove when storage is unavailable.
  }
};

// `sessionStorage` variants, same guarantees, and mirroring the `localStorage`
// pair above: a raw-string read/write plus JSON helpers layered on top. Session
// scope is for state that should survive a navigation or a reload but must NOT
// outlive the tab — crash-recovery buffers for edits the server has not accepted
// yet, and per-tab markers. Persisting those to `localStorage` would resurrect
// them weeks later, on top of whatever the record holds by then.

// Returns the stored string, or null on any failure / missing storage. Use this
// rather than the JSON pair for a plain string flag (a build id, a marker):
// JSON-quoting the value would change the bytes every already-open tab holds.
export const safeReadSession = (key) => {
  try {
    return globalThis.sessionStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

export const safeWriteSession = (key, value) => {
  try {
    globalThis.sessionStorage?.setItem(key, value);
  } catch {
    // Ignore — the value stays in memory when persistence is unavailable.
  }
};

export const safeReadJsonSession = (key, fallback = null) => {
  const raw = safeReadSession(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

// Best-effort JSON write. Serialization is inside the guard for the same reason
// as `safeWriteJsonStorage` — `JSON.stringify` throws on circular/BigInt values.
export const safeWriteJsonSession = (key, value) => {
  try {
    globalThis.sessionStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore — the value stays in memory when persistence is unavailable.
  }
};

export const safeRemoveSession = (key) => {
  try {
    globalThis.sessionStorage?.removeItem(key);
  } catch {
    // Ignore — nothing persisted to remove when storage is unavailable.
  }
};
