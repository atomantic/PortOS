// Current instant as an ISO-8601 string (`nowIso`), one definition for every service that stamps records.
//
// Reads `new Date()` on each call so fake timers and `vi.setSystemTime` control it like the inline expression it replaces.

/** `new Date().toISOString()`. */
export const nowIso = () => new Date().toISOString();
