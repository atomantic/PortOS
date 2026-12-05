/** Validate an isolated repair diff before it can reach the live checkout. */
import { isAbsolute, normalize } from 'node:path';

const DEFAULT_MAX_DIFF_BYTES = 200 * 1024; // 200 KB — a bug fix, not a rewrite

// Files the autofixer must never modify on the live checkout, even if the diff
// applies cleanly. Secrets, VCS internals, and CI/hook config are out of scope.
// Case-insensitive so variants like .Npmrc or .GitHub/ cannot bypass the gate
// on case-insensitive filesystems (macOS APFS, Windows NTFS).
const FORBIDDEN_PATH_PATTERNS = [
  /(^|[\\/])\.git([\\/]|$)/i,
  /(^|[\\/])\.env(\.|$)/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])id_rsa/i,
  /\.pem$/i,
  /(^|[\\/])\.github([\\/]|$)/i,
  /(^|[\\/])\.claude([\\/]|$)/i,
  /(^|[\\/])\.(codex|agents)([\\/]|$)/i,
  /(^|[\\/])\.mcp\.json$/i,
];

// Reject symlinks (120000) and gitlinks/submodules (160000) across creations,
// deletions, mode changes, and in-place symlink target edits (index line only).
const DISALLOWED_MODE_PATTERNS = [
  /(?:^|\n)(?:new file |deleted file |old |new )?mode (?:120000|160000)\b/,
  /(?:^|\n)index [0-9a-f]+\.\.[0-9a-f]+ (?:120000|160000)\b/i,
];

const BINARY_DIFF_PATTERNS = [
  /(?:^|\n)GIT binary patch\r?(?:\n|$)/,
  /(?:^|\n)Binary files .+ differ\r?(?:\n|$)/,
];

const C_ESCAPE_BYTES = {
  '\\': 0x5c,
  '"': 0x22,
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
};

// Decode one git C-quoted path token starting at `startIdx`, buffering raw
// bytes so multi-byte UTF-8 octal sequences (e.g. `\303\251` -> `é`) stay intact.
function readGitPathToken(str, startIdx = 0) {
  if (str[startIdx] !== '"') return null;
  const bytes = [];
  for (let i = startIdx + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"') {
      return { value: Buffer.from(bytes).toString('utf8'), nextIndex: i + 1 };
    }
    if (ch === '\\') {
      i += 1;
      if (i >= str.length) return null;
      const esc = str[i];
      if (Object.hasOwn(C_ESCAPE_BYTES, esc)) {
        bytes.push(C_ESCAPE_BYTES[esc]);
        continue;
      }
      const oct = str.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        const byte = Number.parseInt(oct, 8);
        if (byte > 0xff) return null;
        bytes.push(byte);
        i += 2;
        continue;
      }
      return null;
    }
    const cp = str.codePointAt(i);
    const fullChar = String.fromCodePoint(cp);
    bytes.push(...Buffer.from(fullChar, 'utf8'));
    i += fullChar.length - 1;
  }
  return null;
}

function stripGitPrefix(rawPath, prefix) {
  return rawPath.startsWith(prefix) && rawPath.length > prefix.length ? rawPath.slice(prefix.length) : null;
}

function readQuotedPath(path, start = 0) {
  const token = readGitPathToken(path, start);
  return token?.nextIndex === path.length ? token.value : null;
}

function splitDiffGitPaths(rest) {
  if (rest.startsWith('"')) {
    const left = readGitPathToken(rest);
    if (!left || rest[left.nextIndex] !== ' ') return null;
    const right = rest.slice(left.nextIndex + 1);
    if (right.startsWith('"')) return [left.value, readQuotedPath(right)];
    return right.includes('"') ? null : [left.value, right];
  }
  if (rest.includes('"')) {
    const sep = rest.indexOf(' "');
    if (sep === -1) return null;
    return [rest.slice(0, sep), readQuotedPath(rest, sep + 1)];
  }

  // Check identical-path midpoint first so paths containing " b/" do not
  // split ambiguously.
  const mid = (rest.length - 1) / 2;
  const left = rest.slice(0, mid);
  const right = rest.slice(mid + 1);
  if (rest[mid] === ' ' && left.startsWith('a/') && right.startsWith('b/') && left.slice(2) === right.slice(2)) {
    return [left, right];
  }
  return /^(a\/.+?) (b\/.+)$/.exec(rest)?.slice(1) ?? null;
}

function parseDiffGitHeader(rest) {
  const pair = splitDiffGitPaths(rest);
  if (!pair?.[1]) return null;
  const left = stripGitPrefix(pair[0], 'a/');
  const right = stripGitPrefix(pair[1], 'b/');
  return left && right ? [left, right] : null;
}

function parseHeaderPath(raw, { stripPrefix = false, allowTabSuffix = false } = {}) {
  let path;
  if (raw.startsWith('"')) {
    const tok = readGitPathToken(raw, 0);
    if (!tok) return { ok: false };
    const trailing = raw.slice(tok.nextIndex);
    if (trailing && (!allowTabSuffix || !trailing.startsWith('\t'))) return { ok: false };
    path = tok.value;
  } else {
    path = allowTabSuffix ? raw.replace(/\t.*$/, '').trim() : raw.trim();
  }
  if (!path || path === '/dev/null') return { ok: true, path: null };
  if (stripPrefix) path = path.replace(/^(?:a|b)\//, '');
  return path ? { ok: true, path } : { ok: true, path: null };
}

function consumeHunkLine(line, remaining) {
  if (remaining.old <= 0 && remaining.new <= 0) return false;

  const prefix = line[0];
  if (prefix === ' ' || prefix === '-') remaining.old = Math.max(0, remaining.old - 1);
  if (prefix === ' ' || prefix === '+') remaining.new = Math.max(0, remaining.new - 1);
  if (prefix === ' ' || prefix === '-' || prefix === '+' || prefix === '\\') return true;
  remaining.old = 0;
  remaining.new = 0;
  return false;
}

function collectFileHeader(line, paths) {
  const fileHeader = line.startsWith('--- ') || line.startsWith('+++ ');
  const renameCopy = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
  if (!fileHeader && !renameCopy) return null;
  const parsed = fileHeader
    ? parseHeaderPath(line.slice(4), { stripPrefix: true, allowTabSuffix: true })
    : parseHeaderPath(renameCopy[1]);
  if (!parsed.ok) return fileHeader ? 'unparseable diff file header' : 'unparseable rename/copy header';
  if (parsed.path) paths.add(parsed.path);
  return null;
}

function parseDiffPaths(diff) {
  const paths = new Set();
  let remaining = { old: 0, new: 0 };

  for (const rawLine of diff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith('diff --git ')) {
      remaining = { old: 0, new: 0 };
      const pair = parseDiffGitHeader(line.slice('diff --git '.length));
      if (!pair) return { ok: false, reason: 'unparseable diff --git header', files: [] };
      paths.add(pair[0]);
      paths.add(pair[1]);
      continue;
    }

    if (consumeHunkLine(line, remaining)) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      remaining.old = Number.parseInt(hunk[2] ?? '1', 10);
      remaining.new = Number.parseInt(hunk[4] ?? '1', 10);
      continue;
    }

    const reason = collectFileHeader(line, paths);
    if (reason) return { ok: false, reason, files: [] };
  }
  return { ok: true, files: Array.from(paths) };
}

// Secret markers that must never be introduced INTO a source file by the agent.
// This is the backstop against "Read a credential file / /proc/self/environ,
// then write it into an allowed source file and promote it." Applied to added
// (`+`) lines only.
const SECRET_LINE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,                 // AWS access key id
  /\baws_secret_access_key\b/i,
  /\bsk-ant-[A-Za-z0-9_-]{12,}/,          // Anthropic
  /\bsk-[A-Za-z0-9]{20,}/,                // OpenAI-style
  /\bghp_[A-Za-z0-9]{20,}/,               // GitHub PAT
  /\bxai-[A-Za-z0-9]{16,}/,               // xAI
  /\bAIza[0-9A-Za-z_-]{20,}/,             // Google API key
];

/**
 * Scan the ADDED lines of a diff for secrets. Rejects on either a known secret
 * pattern or a literal occurrence of one of the caller-supplied `secretValues`
 * (the live env's provider-auth values), so an agent can't smuggle a credential
 * it read at runtime into the promoted repository.
 *
 * @param {string} diff
 * @param {string[]} [secretValues] live secret values to reject verbatim
 * @returns {string|null} a short marker of what matched, or null when clean
 */
export function scanDiffForSecrets(diff, secretValues = []) {
  if (typeof diff !== 'string' || !diff) return null;
  const values = (Array.isArray(secretValues) ? secretValues : [])
    .filter((v) => typeof v === 'string' && v.length >= 8);
  for (const raw of diff.split('\n')) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
    const line = raw.slice(1);
    for (const re of SECRET_LINE_PATTERNS) {
      if (re.test(line)) return `secret pattern ${re}`;
    }
    for (const v of values) {
      if (line.includes(v)) return 'live credential value';
    }
  }
  return null;
}

/**
 * Validate an agent-proposed diff before it can be promoted to the live
 * checkout. Rejects: empty diffs, oversized diffs, malformed headers,
 * symlink/gitlink/binary entries, absolute paths, `..` traversal, edits to
 * forbidden files (secrets, .git, CI config), and diffs that introduce
 * credentials (pattern or a live env secret value).
 *
 * @param {string} diff  unified diff (git diff output)
 * @param {{ maxBytes?: number, secretValues?: string[] }} [opts]
 * @returns {{ ok: boolean, reason?: string, files: string[] }}
 */
export function validateProposedDiff(diff, opts = {}) {
  const maxBytes = opts.maxBytes || DEFAULT_MAX_DIFF_BYTES;
  if (typeof diff !== 'string' || diff.trim().length === 0) {
    return { ok: false, reason: 'no changes produced', files: [] };
  }
  if (Buffer.byteLength(diff, 'utf8') > maxBytes) {
    return { ok: false, reason: `diff exceeds ${maxBytes} bytes`, files: [] };
  }
  const parsed = parseDiffPaths(diff);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason, files: [] };
  }
  const { files } = parsed;
  if (files.length === 0) {
    return { ok: false, reason: 'diff touches no files', files: [] };
  }
  if (DISALLOWED_MODE_PATTERNS.some((re) => re.test(diff))) {
    return { ok: false, reason: 'symlink and gitlink entries are not allowed', files };
  }
  if (BINARY_DIFF_PATTERNS.some((re) => re.test(diff))) {
    return { ok: false, reason: 'binary diffs are not allowed', files };
  }
  const secret = scanDiffForSecrets(diff, opts.secretValues);
  if (secret) {
    return { ok: false, reason: `diff introduces a credential (${secret})`, files };
  }
  for (const file of files) {
    const reason = rejectedPathReason(file);
    if (reason) return { ok: false, reason, files };
  }
  return { ok: true, files };
}

function rejectedPathReason(file) {
  if (file.includes('\0')) return 'null byte in path not allowed';
  if (isAbsolute(file) || file.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(file)) {
    return `absolute path not allowed: ${file}`;
  }
  const norm = normalize(file);
  if (norm.startsWith('..') || norm.split(/[\\/]/).includes('..')) return `path escapes repo: ${file}`;
  if (FORBIDDEN_PATH_PATTERNS.some((re) => re.test(file))) return `forbidden path: ${file}`;
  return null;
}
