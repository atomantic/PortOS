/**
 * Sample host file-table pressure continuously and preserve bounded pre-failure telemetry.
 *
 * Storage: `file-primary` machine-local diagnostic evidence needed before DB
 * availability. Atomic compact JSON, 24h/1440 observation cap, no federation
 * or backup/restore; process census retains only the last bounded count list.
 */
import { join } from 'node:path';
import { access, readFile, lstat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { PATHS, atomicWrite } from '../lib/fileUtils.js';
import { FILE_DESCRIPTOR_THRESHOLDS, readFileDescriptorPressure, unavailableFileTable } from '../lib/fileDescriptorPressure.js';
import { fileDescriptorCensusSchema, fileDescriptorPressureRecordSchema, fileDescriptorSampleSchema } from '../lib/fileDescriptorPressureValidation.js';
import { noteReadinessChanged } from './readinessSignal.js';

const FILE = join(PATHS.data, 'system-health', 'file-descriptors.json');
const MAX_FILE_BYTES = 512 * 1024;
export const FILE_DESCRIPTOR_SAMPLE_MS = 60_000;
const NORMAL_HISTORY_MS = 5 * FILE_DESCRIPTOR_SAMPLE_MS;
const STALE_MS = 3 * FILE_DESCRIPTOR_SAMPLE_MS;
const HISTORY_MS = 24 * 60 * 60_000;
const MAX_HISTORY = 1440;
const EARLY_CENSUS_MS = 10 * FILE_DESCRIPTOR_SAMPLE_MS;
const PRESSURE_CENSUS_MS = 5 * FILE_DESCRIPTOR_SAMPLE_MS;
const CENSUS_TIMEOUT_MS = 1800;
const EVENT_ID = 'host-file-descriptor-pressure';
const exec = promisify(execFile);
const empty = () => ({ version: 1, latest: null, lastKnown: null, episodeAt: null, observations: [], lastCensus: null });

async function readRecord(path) {
  // Bounded regenerable operational evidence, never trust arbitrary file contents.
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return empty();
  const data = await readFile(path, { encoding: 'utf8', signal: AbortSignal.timeout(1500) }).catch(() => null);
  if (data === null || Buffer.byteLength(data) > MAX_FILE_BYTES) return empty();
  try { return fileDescriptorPressureRecordSchema.parse(JSON.parse(data)); }
  catch { return empty(); }
}

async function countProcesses({ platform = process.platform, run = exec } = {}) {
  const options = {
    timeout: CENSUS_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8192,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  };
  try {
    let result;
    if (platform === 'darwin') {
      // Optional existing Python, no install, pip, site startup or Apple
      // command-line-tools stub launch. The aggregate sysctl needs no Python.
      // Fixed local candidates only, avoiding a slow PATH subprocess or an
      // Apple CLI-tools stub on a bare host. No dependency is installed.
      const candidates = [join(PATHS.data, 'python', 'venv', 'bin', 'python3'),
        '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/Library/Frameworks/Python.framework/Versions/Current/bin/python3'];
      let python;
      for (const candidate of candidates) {
        if (await access(candidate, fsConstants.X_OK).then(() => true, () => false)) { python = candidate; break; }
      }
      if (!python) return null;
      result = await run(python, ['-I', '-S', '-B', join(import.meta.dirname, '../lib/darwinFileDescriptorCensus.py')], options);
    } else if (platform === 'linux') {
      result = await run(process.execPath, [join(import.meta.dirname, '../lib/linuxFileDescriptorCensus.js')], options);
    } else return null;
    const parsed = fileDescriptorCensusSchema.safeParse(JSON.parse(result.stdout));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function shouldCollectDescriptorCensus(sample, previousAttemptAt, now) {
  // Early diagnostics capture a rising table before it reaches alert pressure.
  // No enumeration at critical exhaustion, an unavailable reading, or low use.
  if (sample.status !== 'ok' || sample.severity === 'critical') return false;
  if (sample.usagePercent < 20 && BigInt(sample.used) < 50_000n) return false;
  const gap = sample.severity === 'warning' ? PRESSURE_CENSUS_MS : EARLY_CENSUS_MS;
  return previousAttemptAt == null || previousAttemptAt > now || now - previousAttemptAt >= gap;
}

function retainHistory(record, sample) {
  const cutoff = sample.observedAt - HISTORY_MS;
  let observations = record.observations.filter(row => row.observedAt >= cutoff && row.observedAt <= sample.observedAt);
  const previous = observations.at(-1);
  // Keep every transition and elevated/unavailable measurement. Healthy history
  // is five-minute resolution; latest is persisted every minute, even when healthy.
  if (!previous || previous.severity !== sample.severity || previous.reason !== sample.reason
    || sample.severity !== 'normal' || sample.observedAt - previous.observedAt >= NORMAL_HISTORY_MS) observations.push(sample);
  observations = observations.slice(-MAX_HISTORY);
  return {
    ...record, latest: sample,
    episodeAt: record.latest?.severity === sample.severity && record.latest?.reason === sample.reason ? (record.episodeAt ?? sample.observedAt) : sample.observedAt,
    lastKnown: sample.status === 'ok' ? sample : record.lastKnown,
    observations,
    lastCensus: record.lastCensus?.observedAt >= cutoff ? record.lastCensus : null,
  };
}

function summarize(record, now, platform) {
  const latest = record.latest;
  // Persisted readings can survive a restart, but stale pressure is not a
  // current healthy or critical measurement. Last known aggregate is retained.
  const stale = latest && (latest.observedAt > now || now - latest.observedAt > STALE_MS);
  const supported = ['darwin', 'linux'].includes(platform);
  const sample = !supported ? { ...unavailableFileTable('unsupported'), observedAt: null }
    : !latest ? { ...unavailableFileTable(), reason: 'not-sampled', observedAt: null }
    : stale ? { ...unavailableFileTable(), status: 'stale', reason: 'stale', observedAt: latest.observedAt } : latest;
  return {
    ...sample, thresholds: FILE_DESCRIPTOR_THRESHOLDS,
    ...(['warning', 'critical'].includes(sample.severity) && { episodeAt: record.episodeAt }),
    ...(sample.status !== 'ok' && { lastKnown: record.lastKnown }),
  };
}

/** One writer and one in-flight poll; reads do not launch OS probes or censuses. */
export function createFileDescriptorMonitor({
  probe = readFileDescriptorPressure, census = countProcesses,
  load = () => readRecord(FILE), save = value => atomicWrite(FILE, JSON.stringify(value), { mode: 0o600, dirMode: 0o700 }),
  platform = process.platform, now = Date.now, onChange = () => noteReadinessChanged('health'),
} = {}) {
  let record;
  let inFlight;
  let lastCensusAttempt;
  let writeUnavailable = false;
  const persist = async value => {
    try {
      await save(value);
      if (writeUnavailable) { writeUnavailable = false; console.log('✅ File descriptor telemetry persistence recovered'); }
    } catch {
      if (!writeUnavailable) console.log('⚠️ File descriptor telemetry could not be persisted; retaining the last on-disk reading');
      writeUnavailable = true;
    }
  };
  const tick = async () => {
    record ??= await load().catch(empty);
    lastCensusAttempt ??= record.lastCensus?.observedAt;
    let raw = await probe().catch(() => unavailableFileTable());
    const observedAt = now();
    const parsed = fileDescriptorSampleSchema.safeParse({ ...raw, observedAt });
    if (!parsed.success) raw = unavailableFileTable();
    const sample = parsed.success ? parsed.data : { ...raw, observedAt };
    const previous = record.latest;
    record = retainHistory(record, sample);
    // Persist the kernel measurement BEFORE optional diagnostic enumeration.
    // ENFILE itself may prevent a write: atomic-write leaves the previous
    // on-disk observation intact, while the live view still reports failure.
    if (sample.status !== 'unsupported') await persist(record);
    if (!previous || previous.severity !== sample.severity || previous.reason !== sample.reason || previous.used !== sample.used || previous.limit !== sample.limit) onChange();
    if (shouldCollectDescriptorCensus(sample, lastCensusAttempt, observedAt)) {
      lastCensusAttempt = observedAt;
      const result = await census().catch(() => null);
      const validated = fileDescriptorCensusSchema.safeParse(result);
      if (validated.success) {
        record = { ...record, lastCensus: { observedAt, ...validated.data } };
        await persist(record);
        onChange();
      }
    }
    return summarize(record, now(), platform);
  };
  const sample = () => {
    inFlight ??= tick().finally(() => { inFlight = null; });
    return inFlight;
  };
  // The CoS runner is a separate process: it reads the persisted monitor record
  // instead of spawning its own probe. The server's UI reads its live cache.
  const current = async () => ['darwin', 'linux'].includes(platform) ? (record ?? await load().catch(empty)) : empty();
  return {
    sample,
    async summary() { return summarize(await current(), now(), platform); },
    async details() {
      const value = await current();
      const cutoff = now() - HISTORY_MS;
      return {
        current: summarize(value, now(), platform),
        observations: value.observations.filter(row => row.observedAt >= cutoff && row.observedAt <= now()),
        lastCensus: value.lastCensus?.observedAt >= cutoff ? value.lastCensus : null,
        persistenceAvailable: !writeUnavailable,
      };
    },
  };
}

const monitor = createFileDescriptorMonitor();
export const getFileDescriptorPressure = () => monitor.summary();
export const getFileDescriptorPressureDetails = () => monitor.details();

export async function startFileDescriptorPressureMonitor() {
  if (!['darwin', 'linux'].includes(process.platform)) return;
  const { schedule, triggerNow } = await import('./eventScheduler.js');
  schedule({ id: EVENT_ID, type: 'interval', intervalMs: FILE_DESCRIPTOR_SAMPLE_MS, handler: monitor.sample });
  // Track initial sample through the same scheduler shutdown/drain boundary.
  void triggerNow(EVENT_ID).catch(() => console.log('⚠️ Initial file descriptor pressure sample did not complete'));
}
