/** Bounded, process-local software job output with sequence numbers for snapshot/live reconciliation. */
import { randomUUID } from 'node:crypto';
import { ServerError } from './errorHandler.js';

const MAX_LINES = 200;
const MAX_LINE_LENGTH = 2000;

// A restart counts as a change: a Node or pm2 update finishes by restarting PortOS.
let changedAt = performance.timeOrigin;
/** When a job last finished that may have changed installed software, successful or not. */
export const softwareChangedAt = () => changedAt;
export const markSoftwareChanged = () => { changedAt = Date.now(); };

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
export function createSoftwareJobRunner({ reserve, busyError, recordMaintenance } = {}) {
  let active = null;
  let recent = null;

  return {
    status: () => ({ job: active?.snapshot() ?? null, lastJob: recent?.snapshot() ?? null }),
    start({ kind, current, work, completeMessage, failureMessage, emit, mapFrame, record, onSettled, lease = reserve?.(kind) }) {
      if (active) {
        lease?.release();
        const { id, startedAt } = active.snapshot();
        throw busyError?.() ?? new ServerError(`${current} already has a job running.`, {
          status: 409, code: 'SOFTWARE_JOB_BUSY', context: { job: { id, label: current, startedAt } },
        });
      }
      const log = createSoftwareJobLog(kind, current);
      active = log;
      const append = (frame) => log.append({ kind, ...(mapFrame ? mapFrame(frame) : frame) });
      const progress = (frame) => emit(append(frame));

      const run = async () => {
        let terminal;
        let result;
        try {
          result = await work(progress, lease);
          terminal = result.success
            ? { event: 'complete', message: completeMessage(result) }
            : { event: 'error', message: result.error || failureMessage, ...(result.code && { code: result.code }) };
        } catch (error) {
          terminal = { event: 'error', message: error?.message || failureMessage, ...(error?.code && { code: error.code }) };
        }
        if (record) {
          try {
            const entry = typeof record === 'function' ? record(result, terminal) : record;
            await recordMaintenance({ kind, error: terminal.event === 'error' ? terminal.message : null, ...entry });
          } catch (error) {
            console.error(`❌ software job: ${kind} job history failed: ${error.message}`);
          }
        }
        const finalFrame = append(terminal);
        recent = log;
        active = null;
        markSoftwareChanged();
        lease?.release();
        try {
          emit(finalFrame);
        } finally {
          await onSettled?.(finalFrame, result);
        }
      };
      setImmediate(() => {
        run().catch((error) => console.error(`❌ software job: ${kind} job notification failed: ${error.message}`));
      });
      return { started: true, jobId: log.id };
    },
  };
}
