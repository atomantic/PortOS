/**
 * Security scan of Hugging Face model downloads: reads a repo's file list, configs, chat templates and each GGUF's header and tail, and records a verdict.
 *
 * The scan never runs a model or a template and never downloads the weights. For
 * each GGUF it reads the header with HTTP Range requests (a few MB even for a
 * large vocabulary), derives where the weights must end, and reads only the
 * bytes after that point. That covers exactly the bytes a loader never reads,
 * which is where hidden payloads live, so a full download adds nothing to it.
 * Every file's `sha256` from the Hub is recorded with the result, so a record
 * names the exact bytes it judged.
 *
 * **Revisions.** A repo-level scan reads the revision already downloaded into
 * the local Hugging Face cache when there is one, and the default branch
 * otherwise. A finished download rescans a recorded repo whose downloaded
 * revision differs from the one judged, and a record whose revision no longer
 * matches the local copy is presented as `stale`, so an old verdict never sits
 * silently beside newer weights.
 *
 * **Warn, never block.** A scan informs; installs proceed whatever it finds,
 * and the owner decides. Results are pushed to the UI as `modelScan:updated`.
 *
 * Storage: `ephemeral-file` (`data/model-scans.json`) — machine-local, never
 * federated, regenerable by scanning again (absent = nothing scanned, no seed),
 * and a non-overridable backup exclude: a restored scan describes repos as they
 * were on another day.
 */

import { basename, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createCachedStore, PATHS } from '../lib/fileUtils.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { createSingleFlight } from '../lib/singleFlight.js';
import { parseGgufHeader, ggufChatTemplates, GGUF_MAX_HEADER_BYTES } from '../lib/ggufHeader.js';
import { scanChatTemplate } from '../lib/modelScanTemplate.js';
import {
  ggufStructureFindings, trailingDataFindings, repoFileFindings, tokenizerConfigTemplates,
  summarizeScan, TRAILING_SAMPLE_BYTES,
} from '../lib/modelScanFiles.js';
import { modelScanKey, isHfRepoId } from '../lib/modelScanTarget.js';
import { getHfCacheRoot, inspectModelCache, repoToDirName } from '../lib/hfCache.js';
import { quantFromGgufFilename } from '../lib/localLlmDisk.js';
import { getHfToken } from './hfToken.js';
import { emitToOperators } from './socketIo.js';

const HF_HOST = 'https://huggingface.co';
const REQUEST_TIMEOUT_MS = 30_000;
const FIRST_HEADER_READ_BYTES = 2 * 1024 * 1024;
const SMALL_FILE_MAX_BYTES = 2 * 1024 * 1024;
const SMALL_FILES = Object.freeze(['config.json', 'tokenizer_config.json', 'chat_template.jinja', 'chat_template.json']);
// Each GGUF costs a few Range requests; a repo with every quant of a model is
// sampled rather than read whole, and the record says how many were left out.
const MAX_GGUF_FILES = 8;
const STORED_TEMPLATE_CHARS = 64 * 1024;
const MAX_RECORDS = 500;
const SCHEMA_VERSION = 1;

let store = null;
const scanStore = () => (store ??= createCachedStore(
  join(PATHS.data, 'model-scans.json'),
  { schemaVersion: SCHEMA_VERSION, scans: {} },
  { context: 'model scans' },
));

/** Test seam. */
export const resetModelScanCache = () => store?.invalidateCache();

const flights = createSingleFlight();

const encodePath = (value) => String(value).split('/').map(encodeURIComponent).join('/');
const resolveUrl = (repo, revision, file) => `${HF_HOST}/${encodePath(repo)}/resolve/${encodeURIComponent(revision)}/${encodePath(file)}`;

const scanError = (message, extra = {}) => Object.assign(new Error(message), extra);

async function hfHeaders(extra = {}) {
  const token = await getHfToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

// Read at most `maxBytes` of a body and cancel the rest. A server that ignores
// a Range header answers 200 with the whole multi-GB file, so a body is never
// read to its end on trust.
async function readCapped(res, maxBytes) {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).subarray(0, maxBytes);
}

async function hfGet(url, { range = null, maxBytes }) {
  const headers = await hfHeaders(range ? { Range: `bytes=${range[0]}-${range[1]}` } : {});
  const res = await fetchWithTimeout(url, { headers }, REQUEST_TIMEOUT_MS);
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw scanError('Hugging Face refused access; the repo may be gated or private', { code: 'HF_ACCESS' });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw scanError(`Hugging Face answered ${res.status} for ${url.replace(HF_HOST, '')}`, { code: res.status === 404 ? 'HF_NOT_FOUND' : 'HF_HTTP' });
  }
  return readCapped(res, maxBytes);
}

async function fetchRange(url, start, end) {
  const buf = await hfGet(url, { range: [start, end], maxBytes: end - start + 1 });
  if (buf.length < end - start + 1) throw scanError(`short read at bytes ${start}-${end}`);
  return buf;
}

const HF_COMMIT_RE = /^[0-9a-f]{40}$/i;

async function fetchRepoRecord(repo, revision) {
  const at = revision ? `/revision/${encodeURIComponent(revision)}` : '';
  const buf = await hfGet(`${HF_HOST}/api/models/${encodePath(repo)}${at}?blobs=true`, { maxBytes: 32 * 1024 * 1024 });
  const model = JSON.parse(buf.toString('utf8'));
  if (!model || typeof model !== 'object' || !Array.isArray(model.siblings) || typeof model.sha !== 'string') {
    throw scanError('Hugging Face returned an unreadable repo record');
  }
  return model;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const fileSize = (sibling) => (Number.isFinite(sibling?.lfs?.size) ? sibling.lfs.size : Number.isFinite(sibling?.size) ? sibling.size : null);

/** Read and judge one remote GGUF: header, padding and the bytes after the last tensor. */
async function scanRemoteGguf(url, size, source) {
  let buf = Buffer.alloc(0);
  let header = null;
  while (!header) {
    try {
      header = parseGgufHeader(buf);
    } catch (err) {
      if (err.code !== 'GGUF_NEED_MORE') throw err;
      const want = Math.min(Math.max(err.needed, buf.length * 2, FIRST_HEADER_READ_BYTES), GGUF_MAX_HEADER_BYTES, size);
      if (want <= buf.length) throw scanError(err.needed > GGUF_MAX_HEADER_BYTES ? 'GGUF header is larger than the scan limit' : 'GGUF header runs past the end of the file');
      buf = Buffer.concat([buf, await fetchRange(url, buf.length, want - 1)]);
    }
  }
  if (buf.length < header.dataStart && header.dataStart <= size) {
    buf = Buffer.concat([buf, await fetchRange(url, buf.length, header.dataStart - 1)]);
  }
  const slack = buf.subarray(header.tensorInfoEnd, Math.min(header.dataStart, buf.length));
  const findings = ggufStructureFindings(header, slack, { source });
  if (header.expectedEnd != null && size > header.expectedEnd) {
    const sampleEnd = Math.min(size, header.alignedEnd + TRAILING_SAMPLE_BYTES);
    const sample = await fetchRange(url, header.expectedEnd, sampleEnd - 1);
    findings.push(...trailingDataFindings({ fileSize: size, expectedEnd: header.expectedEnd, alignedEnd: header.alignedEnd, sample, source }));
  } else if (header.expectedEnd != null) {
    findings.push(...trailingDataFindings({ fileSize: size, expectedEnd: header.expectedEnd, alignedEnd: header.alignedEnd, sample: null, source }));
  }
  return { findings, templates: ggufChatTemplates(header.metadata), architecture: header.metadata['general.architecture'] ?? null };
}

/**
 * The GGUF files a target covers: the named file, every shard of the named
 * quant, or (no quant) a sample across the repo.
 */
export function selectGgufFiles(siblings, { quant = null, file = null } = {}) {
  const ggufs = siblings.filter((s) => /\.gguf$/i.test(s?.rfilename || ''));
  if (file) return { files: ggufs.filter((s) => s.rfilename === file), skipped: 0 };
  const wanted = quant
    ? ggufs.filter((s) => quantFromGgufFilename(s.rfilename)?.toLowerCase() === quant.toLowerCase())
    : ggufs;
  return { files: wanted.slice(0, MAX_GGUF_FILES), skipped: Math.max(0, wanted.length - MAX_GGUF_FILES) };
}

function parseJsonText(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const cachedAt = async (repo, revision) => (await inspectModelCache(repo, { revision }).catch(() => null))?.cached === true;

/**
 * The commit of the repo's copy in the local Hugging Face cache, or null when
 * no complete copy can be named. Downloads and renders resolve the default
 * branch, and the hub records that resolution in `refs/main`, so that commit
 * wins when its snapshot is complete; otherwise the newest complete snapshot.
 * A partial or unidentifiable copy answers null, so nothing is compared
 * against it.
 */
export async function localSnapshotRevision(repo) {
  const ref = (await readFile(join(getHfCacheRoot(), repoToDirName(repo), 'refs', 'main'), 'utf8').catch(() => '')).trim().toLowerCase();
  if (HF_COMMIT_RE.test(ref) && await cachedAt(repo, ref)) return ref;
  const { cached, snapshotPath } = await inspectModelCache(repo).catch(() => ({ cached: false, snapshotPath: null }));
  const name = cached && snapshotPath ? basename(snapshotPath).toLowerCase() : null;
  return name && HF_COMMIT_RE.test(name) ? name : null;
}

async function runScan({ repo, quant, file, revision: wanted, trigger }) {
  const model = await fetchRepoRecord(repo, wanted);
  const revision = model.sha;
  const siblings = model.siblings.filter((s) => typeof s?.rfilename === 'string');
  const names = siblings.map((s) => s.rfilename);
  const findings = [];
  const files = [];
  const notes = [];
  const templateSources = new Map(); // sha256 -> { text, sources }
  let scannedCount = 0;
  let errorCount = 0;
  // Parts of the target left unread on purpose (over a size limit, not in the
  // repo, past the file cap): no error, but no verdict on them either.
  let uncoveredCount = 0;

  const addTemplates = (templates, prefix) => {
    for (const { key, text } of templates) {
      const hash = sha256(text);
      const entry = templateSources.get(hash) || { text, sources: [] };
      entry.sources.push(prefix ? `${prefix} → ${key}` : key);
      templateSources.set(hash, entry);
    }
  };

  const small = {};
  for (const name of SMALL_FILES) {
    const sibling = siblings.find((s) => s.rfilename === name);
    if (!sibling) continue;
    const size = fileSize(sibling);
    if (size != null && size > SMALL_FILE_MAX_BYTES) {
      notes.push(`${name} is ${size} bytes, over the scan limit; not read`);
      uncoveredCount += 1;
      continue;
    }
    try {
      small[name] = (await hfGet(resolveUrl(repo, revision, name), { maxBytes: SMALL_FILE_MAX_BYTES })).toString('utf8');
      files.push({ name, sha256: sibling.lfs?.sha256 ?? null, size, status: 'scanned' });
      scannedCount += 1;
    } catch (err) {
      files.push({ name, sha256: sibling.lfs?.sha256 ?? null, size, status: 'error', error: err.message });
      errorCount += 1;
    }
  }
  const config = parseJsonText(small['config.json'] ?? 'null');
  const tokenizerConfig = parseJsonText(small['tokenizer_config.json'] ?? 'null');
  findings.push(...repoFileFindings(names, { config, tokenizerConfig }));
  addTemplates(tokenizerConfigTemplates(tokenizerConfig), 'tokenizer_config.json');
  if (small['chat_template.jinja']) addTemplates([{ key: 'chat_template.jinja', text: small['chat_template.jinja'] }], null);
  const chatTemplateJson = parseJsonText(small['chat_template.json'] ?? 'null');
  if (typeof chatTemplateJson?.chat_template === 'string') addTemplates([{ key: 'chat_template', text: chatTemplateJson.chat_template }], 'chat_template.json');

  const { files: ggufs, skipped } = selectGgufFiles(siblings, { quant, file });
  if ((quant || file) && ggufs.length === 0) {
    notes.push(`No GGUF file in the repo matches ${file || quant}`);
    uncoveredCount += 1;
  }
  if (skipped) {
    notes.push(`${skipped} more GGUF file(s) were not scanned; scan a specific quant to cover them`);
    uncoveredCount += skipped;
  }
  for (const sibling of ggufs) {
    const name = sibling.rfilename;
    const size = fileSize(sibling);
    const entry = { name, sha256: sibling.lfs?.sha256 ?? null, size };
    if (size == null) {
      files.push({ ...entry, status: 'error', error: 'Hugging Face did not report the file size' });
      errorCount += 1;
      continue;
    }
    try {
      const result = await scanRemoteGguf(resolveUrl(repo, revision, name), size, name);
      findings.push(...result.findings);
      addTemplates(result.templates, name);
      files.push({ ...entry, status: 'scanned', architecture: result.architecture });
      scannedCount += 1;
    } catch (err) {
      files.push({ ...entry, status: 'error', error: err.message });
      if (err.code === 'GGUF_MALFORMED') findings.push({ severity: 'warn', code: 'gguf_unreadable', source: name, message: `File is not a readable GGUF: ${err.message}` });
      errorCount += 1;
    }
  }

  const templates = [];
  for (const [hash, { text, sources }] of templateSources) {
    findings.push(...scanChatTemplate(text, { source: sources[0] }));
    templates.push({
      sha256: hash,
      sources,
      chars: text.length,
      text: text.slice(0, STORED_TEMPLATE_CHARS),
      truncated: text.length > STORED_TEMPLATE_CHARS,
    });
  }
  return {
    revision,
    // The file list itself was read, so the scan covered something even when every file failed.
    ...summarizeScan(findings, { scannedCount: scannedCount + 1, errorCount, uncoveredCount }),
    findings,
    files,
    templates,
    notes,
    trigger,
  };
}

async function saveRecord(record) {
  await scanStore().mutate((doc) => {
    const scans = doc?.scans && typeof doc.scans === 'object' ? doc.scans : {};
    scans[record.key] = record;
    const keys = Object.keys(scans);
    if (keys.length > MAX_RECORDS) {
      keys.sort((a, b) => String(scans[a]?.scannedAt).localeCompare(String(scans[b]?.scannedAt)));
      for (const key of keys.slice(0, keys.length - MAX_RECORDS)) delete scans[key];
    }
    return { schemaVersion: SCHEMA_VERSION, scans };
  });
}

/**
 * Scan a Hugging Face repo (optionally one quant or one file) and record the result.
 *
 * Never throws for a scan failure: an unreachable repo is recorded as verdict
 * `error` with the reason, so a failed scan can never read as clean.
 *
 * `revision` pins a commit; a repo-level target without one scans the locally
 * downloaded revision when there is one, else the default branch.
 *
 * @param {{ repo: string, quant?: string|null, file?: string|null, revision?: string|null, trigger?: 'manual'|'install'|'add-model'|'download' }} target
 * @returns {Promise<object>} the stored record
 */
export function scanHfModel({ repo, quant = null, file = null, revision = null, trigger = 'manual' }) {
  if (!isHfRepoId(repo)) throw scanError(`"${repo}" is not a Hugging Face repo id`, { status: 400 });
  const key = modelScanKey({ repo, quant: file ? null : quant });
  return flights.run(key, async () => {
    const started = Date.now();
    const base = { key, repo, quant: file ? null : quant, file, scannedAt: new Date().toISOString() };
    const wanted = revision || (quant || file ? null : await localSnapshotRevision(repo));
    const result = await runScan({ repo, quant, file, revision: wanted, trigger }).catch((err) => ({
      verdict: 'error', incomplete: true, counts: { danger: 0, warn: 0, info: 0 },
      error: err.message, errorCode: err.code ?? null, findings: [], files: [], templates: [], notes: [], trigger,
    }));
    const record = { ...base, ...result, durationMs: Date.now() - started };
    await saveRecord(record).catch((err) => console.log(`⚠️ Model scan for ${repo} not saved: ${err.message}`));
    const marker = { clean: '✅', partial: 'ℹ️', warn: '⚠️', danger: '🚨', error: '⚠️' }[record.verdict];
    console.log(`${marker} Model scan ${key}: ${record.verdict} (${record.counts.danger} danger, ${record.counts.warn} warn${record.error ? `; ${record.error}` : ''})`);
    emitToOperators('modelScan:updated', { key, scan: await presentRecord(summarizeRecord(record)) });
    return presentRecord(record);
  });
}

// Lists and socket pushes leave out template text (up to 64 KB per template);
// the detail read carries it.
const summarizeRecord = (record) => ({
  ...record,
  templates: (record.templates || []).map(({ text: _text, ...rest }) => rest),
});

// A repo-level record judged one revision; when the local cache now holds
// another, say so instead of letting the old verdict stand for the new files.
// Quant records describe what Ollama or LM Studio pulled, which never lands
// in the Hugging Face cache, so they have no local revision to compare.
async function presentRecord(record) {
  if (record.quant || record.file || !record.revision) return { ...record, stale: false, localRevision: null };
  const localRevision = await localSnapshotRevision(record.repo);
  return { ...record, stale: Boolean(localRevision && localRevision !== record.revision.toLowerCase()), localRevision };
}

async function storedScans() {
  const doc = await scanStore().load();
  return doc?.scans && typeof doc.scans === 'object' ? doc.scans : {};
}

/** Every stored scan without template text, newest first, each marked `stale` against the local copy. */
export async function listModelScans() {
  const scans = Object.values(await storedScans())
    .filter((scan) => scan && typeof scan.key === 'string')
    .sort((a, b) => String(b.scannedAt).localeCompare(String(a.scannedAt)));
  return Promise.all(scans.map((scan) => presentRecord(summarizeRecord(scan))));
}

/** One stored scan with its template text, or null when that key was never scanned. */
export async function getModelScan(key) {
  const scan = (await storedScans())[key];
  return scan && typeof scan.key === 'string' ? presentRecord(scan) : null;
}

/**
 * After a download of `repo` finishes: when the repo has a scan record that
 * judged a different revision than the one now on disk, scan the downloaded
 * revision in the background. Repos nobody scanned (the built-in catalog) are
 * left alone. Never throws.
 */
export async function rescanDownloadedRevision(repo) {
  if (!isHfRepoId(repo)) return;
  const existing = (await storedScans().catch(() => ({})))[modelScanKey({ repo })];
  if (!existing) return;
  const local = await localSnapshotRevision(repo);
  if (!local || local === String(existing.revision || '').toLowerCase()) return;
  scanInBackground({ repo, revision: local }, 'download');
}

/**
 * Start a scan in the background for an install or an added model. Logs and
 * swallows failure: a scan must never fail or delay the install it rides on.
 *
 * @param {{ repo: string, quant?: string|null, file?: string|null, revision?: string|null }|null} target
 *   null (a model not on Hugging Face) is a no-op.
 * @param {'install'|'add-model'|'download'} trigger
 */
export function scanInBackground(target, trigger) {
  if (!target || !isHfRepoId(target.repo)) return;
  Promise.resolve()
    .then(() => scanHfModel({ ...target, trigger }))
    .catch((err) => console.log(`⚠️ Background model scan for ${target.repo} failed: ${err.message}`));
}
