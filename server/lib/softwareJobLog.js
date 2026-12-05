/**
 * Bounded in-memory line log for one long-running software job, so a status read can restore progress after Settings reloads.
 */

const DEFAULT_CAPACITY = 200;
const MAX_LINE = 500;

/**
 * One job's recent output. `start` replaces any previous job. `active` is null
 * once `finish` or `reset` runs, which is what status reads to decide `busy`.
 */
export function createSoftwareJobLog({ capacity = DEFAULT_CAPACITY } = {}) {
  let record = null;
  const snapshot = () => (record ? {
    id: record.id,
    kind: record.kind,
    startedAt: record.startedAt,
    current: record.current,
    lines: record.lines.slice(),
    ...record.extra,
  } : null);

  return {
    start({ id, kind, current = null, ...extra }) {
      record = { id, kind, current, extra, startedAt: new Date().toISOString(), lines: [] };
      return snapshot();
    },
    note(line) {
      if (!record) return null;
      const text = String(line ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE);
      if (!text || record.lines.at(-1) === text) return snapshot();
      record.lines.push(text);
      if (record.lines.length > capacity) record.lines.splice(0, record.lines.length - capacity);
      return snapshot();
    },
    patch({ current, ...extra } = {}) {
      if (!record) return null;
      if (current !== undefined) record.current = current;
      if (Object.keys(extra).length) Object.assign(record.extra, extra);
      return snapshot();
    },
    finish() {
      record = null;
    },
    active() {
      return snapshot();
    },
    reset() {
      record = null;
    },
  };
}

const logs = new Map();

/** The process-wide log for a named software job (`ytdlp`, `backend-upgrade`, …). */
export function softwareJobLog(name) {
  let log = logs.get(name);
  if (!log) {
    log = createSoftwareJobLog();
    logs.set(name, log);
  }
  return log;
}
