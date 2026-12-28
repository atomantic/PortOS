/**
 * Model-scan findings for a repo's file list, a GGUF header's structure and the bytes after its last tensor, plus the verdict roll-up.
 *
 * Three kinds of evidence, each pure so the service can feed it bytes from HTTP
 * Range reads or from disk:
 *
 *  - **File list.** Pickle-format weights (`.bin`, `.pt`, `.ckpt`, …) run code
 *    when loaded with `torch.load`; `.py` files and an `auto_map` entry are
 *    custom model code; executables and scripts have no place in a model repo.
 *    PortOS itself loads only safetensors and GGUF and does not run custom model
 *    code for models you add (a few bundled lanes, such as ACE-Step, pass
 *    `trust_remote_code` for the models they ship with), so these are warnings about what other tools could do
 *    with the download, except executables, which are flagged as dangerous.
 *  - **GGUF structure.** Duplicate metadata keys, non-zero bytes in the padding
 *    before the weights, tensors off their alignment.
 *  - **Trailing bytes.** A runtime reads exactly the ranges the tensor table
 *    names, so data past the last tensor is never read by a loader; real
 *    attacks hid programs there for a poisoned template to unpack.
 */

/** Bytes of trailing data sampled for signatures and entropy. */
export const TRAILING_SAMPLE_BYTES = 64 * 1024;
// Trailing data above this size, or as random as compressed/encrypted bytes,
// is a payload rather than a stray footer.
const TRAILING_DANGER_BYTES = 64 * 1024;
const HIGH_ENTROPY_BITS = 7.5;
const ENTROPY_MIN_SAMPLE = 1024;

const SEVERITY_RANK = Object.freeze({ info: 0, warn: 1, danger: 2 });

// File signatures at the start of trailing data. Anchored at a fixed offset, so
// the short `MZ` is reliable here in a way it is not in free text.
const FILE_SIGNATURES = Object.freeze([
  { label: 'Windows program (MZ)', bytes: [0x4d, 0x5a] },
  { label: 'ELF program', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { label: 'Mach-O program', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: 'Mach-O program', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { label: 'Mach-O universal program', bytes: [0xca, 0xfe, 0xba, 0xbe] },
  { label: 'ZIP archive', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { label: 'gzip data', bytes: [0x1f, 0x8b] },
  { label: '7z archive', bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { label: 'RAR archive', bytes: [0x52, 0x61, 0x72, 0x21] },
  { label: 'xz data', bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { label: 'zstd data', bytes: [0x28, 0xb5, 0x2f, 0xfd] },
  { label: 'bzip2 data', bytes: [0x42, 0x5a, 0x68] },
  { label: 'shell script', bytes: [0x23, 0x21] },
]);

const detectSignature = (bytes) => FILE_SIGNATURES
  .find((sig) => sig.bytes.every((byte, index) => bytes[index] === byte))?.label || null;

/** Shannon entropy in bits per byte (0-8). */
export function byteEntropy(bytes) {
  if (!bytes?.length) return 0;
  const counts = new Uint32Array(256);
  for (const byte of bytes) counts[byte] += 1;
  let bits = 0;
  for (const count of counts) {
    if (!count) continue;
    const p = count / bytes.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

const isAllZero = (bytes) => bytes.every((byte) => byte === 0);

const formatSize = (bytes) => (bytes >= 1024 * 1024
  ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} bytes`);

/**
 * Findings from a parsed GGUF header plus the padding between the tensor table
 * and the weights (`slack`, the bytes `[tensorInfoEnd, dataStart)`).
 *
 * @param {ReturnType<import('./ggufHeader.js').parseGgufHeader>} header
 * @param {Buffer|null} slack
 * @param {{ source: string }} options
 */
export function ggufStructureFindings(header, slack, { source }) {
  const findings = [];
  if (header.duplicateKeys.length) {
    findings.push({ severity: 'warn', code: 'gguf_duplicate_keys', source, message: `Metadata repeats ${header.duplicateKeys.length} key(s): ${header.duplicateKeys.slice(0, 5).join(', ')}` });
  }
  if (slack && !isAllZero(slack)) {
    findings.push({ severity: 'danger', code: 'gguf_padding_data', source, message: `The padding before the weights holds ${slack.filter((b) => b !== 0).length} non-zero bytes; writers fill it with zeros` });
  }
  if (header.misalignedTensors > 0) {
    findings.push({ severity: 'warn', code: 'gguf_misaligned_tensors', source, message: `${header.misalignedTensors} tensor(s) start off the file's ${header.alignment}-byte alignment` });
  }
  if (header.expectedEnd == null) {
    findings.push({ severity: 'info', code: 'gguf_unknown_tensor_type', source, message: `Tensor type(s) ${header.unknownTensorTypes.join(', ')} have no known size, so trailing data could not be checked` });
  }
  return findings;
}

/**
 * Findings for the bytes after the last tensor.
 *
 * Writers pad each tensor to the alignment, so a file may end at `expectedEnd`
 * or at `alignedEnd`; the bytes between the two must be zero. Anything past
 * `alignedEnd` is trailing data.
 *
 * @param {{ fileSize: number, expectedEnd: number, alignedEnd: number, sample: Buffer|null, source: string }} input
 *   `sample` holds the file's bytes from `expectedEnd` onward (up to
 *   `TRAILING_SAMPLE_BYTES` past `alignedEnd`).
 */
export function trailingDataFindings({ fileSize, expectedEnd, alignedEnd, sample, source }) {
  if (!Number.isFinite(fileSize) || expectedEnd == null) return [];
  if (fileSize < expectedEnd) {
    return [{ severity: 'warn', code: 'gguf_truncated', source, message: `File is ${formatSize(expectedEnd - fileSize)} shorter than its tensor table says` }];
  }
  const findings = [];
  const padLength = Math.min(fileSize, alignedEnd) - expectedEnd;
  const padding = sample?.subarray(0, padLength);
  if (padding?.length && !isAllZero(padding)) {
    findings.push({ severity: 'warn', code: 'gguf_tail_padding_data', source, message: 'The padding after the last tensor is not all zeros' });
  }
  const trailingBytes = fileSize - alignedEnd;
  if (trailingBytes <= 0) return findings;

  const trailing = sample?.subarray(alignedEnd - expectedEnd) ?? Buffer.alloc(0);
  const signature = detectSignature(trailing);
  const entropy = trailing.length >= ENTROPY_MIN_SAMPLE ? byteEntropy(trailing) : null;
  const reasons = [];
  if (signature) reasons.push(`starts like a ${signature}`);
  if (entropy != null && entropy >= HIGH_ENTROPY_BITS) reasons.push(`looks compressed or encrypted (entropy ${entropy.toFixed(2)} of 8)`);
  if (trailingBytes > TRAILING_DANGER_BYTES) reasons.push('is larger than any honest footer');
  findings.push({
    severity: reasons.length ? 'danger' : 'warn',
    code: 'gguf_trailing_data',
    source,
    message: `${formatSize(trailingBytes)} of data after the last tensor, where no loader reads${reasons.length ? `; it ${reasons.join(', ')}` : ''}`,
  });
  return findings;
}

// Pickle-backed formats. A tokenizer `.bin` is not pickle; sentencepiece and
// similar vocab files share the extension.
const PICKLE_RE = /\.(?:pt|pth|ckpt|pkl|pickle|joblib|bin)$/i;
const NON_PICKLE_BIN_RE = /(?:^|\/)(?:tokenizer|sentencepiece|spiece|vocab)[^/]*\.bin$/i;
const EXECUTABLE_RE = /\.(?:exe|dll|msi|scr|bat|cmd|ps1|vbs|vbe|jse?|wsf|hta|jar|com|app|dmg|pkg|apk)$/i;
const NATIVE_OR_SCRIPT_RE = /\.(?:sh|bash|zsh|so|dylib)$/i;
const ARCHIVE_RE = /\.(?:zip|7z|rar|tar|tgz|tar\.gz|tar\.xz|tar\.bz2)$/i;
const MAX_NAMES_LISTED = 5;

const listNames = (names) => `${names.slice(0, MAX_NAMES_LISTED).join(', ')}${names.length > MAX_NAMES_LISTED ? ` and ${names.length - MAX_NAMES_LISTED} more` : ''}`;

const hasAutoMap = (config) => Boolean(config && typeof config === 'object' && config.auto_map && typeof config.auto_map === 'object');

/**
 * Findings from a repo's file names and its small config documents.
 *
 * @param {string[]} fileNames Repo-relative paths.
 * @param {{ config?: object|null, tokenizerConfig?: object|null }} [configs]
 */
export function repoFileFindings(fileNames, { config = null, tokenizerConfig = null } = {}) {
  const names = (fileNames || []).filter((name) => typeof name === 'string');
  const findings = [];
  const executables = names.filter((name) => EXECUTABLE_RE.test(name));
  if (executables.length) {
    findings.push({ severity: 'danger', code: 'repo_executables', message: `Repo ships program or script files a model never needs: ${listNames(executables)}` });
  }
  const pickles = names.filter((name) => PICKLE_RE.test(name) && !NON_PICKLE_BIN_RE.test(name));
  if (pickles.length) {
    findings.push({ severity: 'warn', code: 'repo_pickle_files', message: `Pickle-format files can run code when loaded with torch.load (PortOS loads safetensors and GGUF only): ${listNames(pickles)}` });
  }
  const python = names.filter((name) => /\.py$/i.test(name));
  if (python.length) {
    findings.push({ severity: 'warn', code: 'repo_python_code', message: `Repo ships Python code: ${listNames(python)}` });
  }
  const autoMapIn = [hasAutoMap(config) && 'config.json', hasAutoMap(tokenizerConfig) && 'tokenizer_config.json'].filter(Boolean);
  if (autoMapIn.length) {
    findings.push({ severity: 'warn', code: 'repo_custom_code', message: `${autoMapIn.join(' and ')} point to custom model code (auto_map); PortOS does not run it for models you add` });
  }
  const native = names.filter((name) => NATIVE_OR_SCRIPT_RE.test(name));
  if (native.length) {
    findings.push({ severity: 'warn', code: 'repo_native_or_shell', message: `Repo ships native libraries or shell scripts: ${listNames(native)}` });
  }
  const archives = names.filter((name) => ARCHIVE_RE.test(name));
  if (archives.length) {
    findings.push({ severity: 'warn', code: 'repo_archives', message: `Repo ships archives whose contents were not scanned: ${listNames(archives)}` });
  }
  return findings;
}

/**
 * The chat templates a `tokenizer_config.json` carries: a string, or a list of
 * `{ name, template }` for named variants.
 *
 * @returns {Array<{ key: string, text: string }>}
 */
export function tokenizerConfigTemplates(tokenizerConfig) {
  const raw = tokenizerConfig?.chat_template;
  if (typeof raw === 'string' && raw) return [{ key: 'chat_template', text: raw }];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry) => typeof entry?.template === 'string' && entry.template)
    .map((entry) => ({ key: `chat_template.${typeof entry.name === 'string' ? entry.name : 'unnamed'}`, text: entry.template }));
}

/**
 * Roll findings and coverage up into one verdict.
 *
 * `error` when nothing could be scanned. `partial` when nothing was found but
 * part of the target went unread (a file failed, was skipped or was not in
 * the repo), so unverified coverage never reads as clean. A warning or danger
 * found anywhere outranks missing coverage: an unreadable shard never hides a
 * finding in another one.
 *
 * @param {Array<{ severity: string }>} findings
 * @param {{ scannedCount: number, errorCount: number, uncoveredCount?: number }} coverage
 * @returns {{ verdict: 'clean'|'partial'|'warn'|'danger'|'error', incomplete: boolean, counts: { danger: number, warn: number, info: number } }}
 */
export function summarizeScan(findings, { scannedCount, errorCount, uncoveredCount = 0 }) {
  const counts = { danger: 0, warn: 0, info: 0 };
  let worst = -1;
  for (const finding of findings) {
    const rank = SEVERITY_RANK[finding.severity];
    if (rank == null) continue;
    counts[finding.severity] += 1;
    worst = Math.max(worst, rank);
  }
  if (scannedCount === 0 && errorCount > 0) return { verdict: 'error', incomplete: true, counts };
  const incomplete = errorCount > 0 || uncoveredCount > 0;
  const verdict = worst >= SEVERITY_RANK.danger ? 'danger' : worst >= SEVERITY_RANK.warn ? 'warn' : incomplete ? 'partial' : 'clean';
  return { verdict, incomplete, counts };
}
