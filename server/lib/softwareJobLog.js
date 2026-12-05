/** Bounded, process-local software job output with sequence numbers for snapshot/live reconciliation. */
import { randomUUID } from 'node:crypto';
import { ServerError } from './errorHandler.js';

const MAX_LINES = 200;
const MAX_LINE_LENGTH = 2000;

export function createSoftwareJobLog(kind, current = null) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const lines = [];
  let sequence = 0;

  return {
    id,
    append(frame) {
      const line = { ...frame, message: String(frame.message ?? '').slice(0, MAX_LINE_LENGTH), jobId: id, startedAt, sequence: ++sequence };
      lines.push(line);
      if (lines.length > MAX_LINES) lines.shift();
      return line;
    },
    snapshot(target = current) {
      return { id, kind, startedAt, current: target, lines: lines.map((line) => ({ ...line })) };
    },
  };
}

export const withoutSoftwareJobLines = (job) => job ? { ...job, lines: [] } : job;

/** Reserve one slot before starting work and retain its latest terminal outcome for reconnecting clients. */
export function createSoftwareJobRunner({ reserve } = {}) {
  let active = null;
  let recent = null;

  return {
    status: () => ({ job: active?.snapshot() ?? null, lastJob: recent?.snapshot() ?? null }),
    start({ kind, current, work, completeMessage, failureMessage, emit, onSettled, lease = reserve?.(kind) }) {
      if (active) {
        lease?.release();
        const { id, startedAt } = active.snapshot();
        throw new ServerError(`${current} already has a job running.`, {
          status: 409, code: 'SOFTWARE_JOB_BUSY', context: { job: { id, label: current, startedAt } },
        });
      }
      const log = createSoftwareJobLog(kind, current);
      active = log;
      const progress = (frame) => emit(log.append(frame));

      const run = async () => {
        let terminal;
        try {
          const result = await work(progress, lease);
          terminal = result.success
            ? { event: 'complete', message: completeMessage(result) }
            : { event: 'error', message: result.error || failureMessage };
        } catch (error) {
          terminal = { event: 'error', message: error.message || failureMessage, ...(error.code && { code: error.code }) };
        }
        recent = log;
        active = null;
        lease?.release();
        try {
          progress(terminal);
        } finally {
          onSettled?.(terminal);
        }
      };
      setImmediate(() => {
        run().catch((error) => console.error(`❌ ${kind} job notification failed: ${error.message}`));
      });
      return { started: true, jobId: log.id };
    },
  };
}
