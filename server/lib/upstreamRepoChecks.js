/**
 * Static checks for a repository someone else maintains, before an agent runs in a checkout of it.
 *
 * PortOS agents run with permission prompts off, so a checkout can act on the machine through files
 * nobody opens: install scripts, agent hooks and MCP servers, a redirected package registry, or an
 * instruction file the agent obeys. These checks read committed text and never execute it.
 *
 * A `hold` finding stops the run until the operator allows it. A `note` is shown and stops nothing.
 * Findings name the file and the rule, never the matched text, which is untrusted. Pure: the caller
 * reads the tree (`services/upstreamScreening.js`).
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { hiddenCodePointSummary, invisibleClusterSummary } from './modelAbuseGuard.js';
import { symlinkTargetEscapesRepo } from './diffHiddenContentScan.js';

const SYMLINK_MODE = '120000';
const GITLINK_MODE = '160000';

const MANIFEST_RE = /(?:^|\/)package\.json$/;
const REGISTRY_CONFIG_RE = /(?:^|\/)(?:\.npmrc|\.yarnrc|\.yarnrc\.yml)$/;
const AGENT_CONFIG_RE = /(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json|\.mcp\.json|\.codex\/(?:config\.toml|hooks\.json)|\.gemini\/settings\.json|\.cursor\/(?:mcp|hooks)\.json|opencode\.jsonc?|\.opencode\/opencode\.jsonc?)$/;
const AGENT_PLUGIN_RE = /(?:^|\/)\.opencode\/plugins?\/.+/;
const INSTRUCTION_RE = /(?:^|\/)(?:AGENTS(?:\.override)?\.md|CLAUDE(?:\.local)?\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.github\/copilot-instructions\.md|\.claude\/(?:commands|skills|agents|rules)\/.+\.md|\.agents\/.+\.md|\.codex\/.+\.md|\.cursor\/rules\/.+)$/i;
const NATIVE_BINARY_RE = /\.(?:exe|dll|so|dylib|node|jar|scr|msi|pkg|dmg)$/i;
const VENDORED_RE = /(?:^|\/)node_modules\//;

// npm runs these on a plain install in a checkout.
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare'];
const RISKY_COMMAND_RE = /\b(?:curl|wget|powershell|pwsh|certutil|osascript)\b|https?:\/\/|\b(?:node|python3?|perl|ruby|deno|bun)\s+(?:-e|-c|--eval|-p)\b|\beval\b|base64|\/dev\/tcp\//i;
const DOWNLOADS_RE = /https?:\/\/|\bfetch\s*\(|\bhttps?\.(?:get|request)\b|\b(?:curl|wget)\b|\burllib\b|\brequests\.get\b/i;
const EXECUTES_RE = /child_process|\bexec(?:Sync|File|FileSync)?\s*\(|\bspawn(?:Sync)?\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|\bos\.system\b|\bsubprocess\b|\bchmod\b|\|\s*(?:ba|z|da)?sh\b/i;
const AGENT_COMMAND_RE = /"?(?:hooks?|mcp(?:_?servers?)?|apiKeyHelper|statusLine|command|plugin|extraKnownMarketplaces|enableAllProjectMcpServers|notify|env)"?\s*[\].:={]/i;

const DEFAULT_REGISTRY_RE = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/?$/i;

/** One finding. `key` binds an operator's decision to this rule, file and exact content. */
export function screeningFinding(severity, category, path, detail, content = '') {
  const key = createHash('sha256').update(JSON.stringify([category, path, content])).digest('hex').slice(0, 32);
  return { key, severity, category, path, detail };
}

/** Parse `git ls-tree -r -z <sha>` into `{ mode, oid, path }` rows. */
export function parseTree(output) {
  return output.split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    const [mode, , oid] = row.slice(0, tab).split(' ');
    return { mode, oid, path: row.slice(tab + 1) };
  });
}

const isRegularFile = ({ mode }) => mode !== SYMLINK_MODE && mode !== GITLINK_MODE;

/** The files whose text the checks need, split by what reads or runs them. */
export function selectScreenedFiles(tree) {
  const files = tree.filter(entry => isRegularFile(entry) && !VENDORED_RE.test(entry.path));
  return {
    manifests: files.filter(({ path }) => MANIFEST_RE.test(path)),
    registryConfigs: files.filter(({ path }) => REGISTRY_CONFIG_RE.test(path)),
    agentConfigs: files.filter(({ path }) => AGENT_CONFIG_RE.test(path)),
    instructions: files.filter(({ path }) => INSTRUCTION_RE.test(path)),
    symlinks: tree.filter(({ mode }) => mode === SYMLINK_MODE),
  };
}

const MAX_LINK_HOPS = 40;
const MAX_LINKED_PATHS = 20_000;

/**
 * The files an agent reaches through the repository's own links, as regular entries at the path it
 * opens: a linked instruction file, or a file under a linked folder. `targets` maps each link to its
 * target text. Links that leave the repository or lead nowhere add nothing here (`checkSymlink` holds
 * the first). `complete` is false when the links expand past what can be checked.
 */
export function resolveLinkedFiles(tree, targets) {
  const files = new Map(tree.filter(isRegularFile).map(entry => [entry.path, entry]));
  const resolve = (path) => {
    const pending = path.split('/');
    const done = [];
    for (let hops = 0; pending.length;) {
      const part = pending.shift();
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (!done.length) return null;
        done.pop();
        continue;
      }
      done.push(part);
      const target = targets.get(done.join('/'));
      if (target === undefined) continue;
      hops += 1;
      if (hops > MAX_LINK_HOPS || target.startsWith('/')) return null;
      done.pop();
      pending.unshift(...target.split('/'));
    }
    return done.join('/');
  };

  const linked = [];
  // `via` holds the real folders this path already went through, so a link to its own parent ends.
  const queue = [...targets.keys()].map(path => ({ path, real: resolve(path), via: [] }));
  for (let visited = 0; queue.length; visited += 1) {
    if (visited >= MAX_LINKED_PATHS) return { files: linked, complete: false };
    const { path, real, via } = queue.pop();
    if (real === null || via.includes(real)) continue;
    const file = files.get(real);
    if (file) {
      linked.push({ ...file, path });
      continue;
    }
    const prefix = real ? `${real}/` : '';
    for (const entry of tree) {
      if (!entry.path.startsWith(prefix) || entry.mode === GITLINK_MODE) continue;
      const inner = `${path}/${entry.path.slice(prefix.length)}`;
      if (isRegularFile(entry)) linked.push({ ...entry, path: inner });
      else queue.push({ path: inner, real: resolve(entry.path), via: [...via, real] });
    }
    if (linked.length > MAX_LINKED_PATHS) return { files: linked, complete: false };
  }
  return { files: linked, complete: true };
}

/** Findings the tree listing alone proves. */
export function checkTreeShape(tree) {
  const findings = [];
  for (const { mode, oid, path } of tree) {
    if (mode === GITLINK_MODE) findings.push(screeningFinding('note', 'submodule', path, 'Git submodule. Its contents were not checked.', oid));
    else if (AGENT_PLUGIN_RE.test(path)) findings.push(screeningFinding('hold', 'agent-plugin', path, 'Code that a coding agent loads when it starts in this repository.', oid));
    else if (NATIVE_BINARY_RE.test(path) && !VENDORED_RE.test(path)) findings.push(screeningFinding('note', 'native-binary', path, 'Compiled program committed to the repository. It cannot be read as source.', oid));
  }
  const vendored = tree.find(({ path }) => VENDORED_RE.test(path));
  if (vendored) findings.push(screeningFinding('note', 'vendored-packages', 'node_modules', 'Installed packages are committed to the repository.'));
  return findings;
}

export const checkSymlink = ({ path, oid }, target) => (symlinkTargetEscapesRepo(path, target)
  ? [screeningFinding('hold', 'symlink-escape', path, 'Link that points outside the repository or at a secrets file.', oid)] : []);

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Repository files an install command names, resolved from the manifest's directory. */
function referencedScripts(command, manifestPath, paths) {
  const dir = posix.dirname(manifestPath);
  return command.split(/[\s"'`;&|()]+/).filter(Boolean)
    .flatMap(token => {
      const path = posix.normalize(posix.join(dir, token));
      return [path, `${path}.js`, `${path}.cjs`, `${path}.mjs`, `${path}/index.js`];
    })
    .filter(path => paths.has(path));
}

/**
 * Install scripts in one package.json. `scripts` lists the repository files those commands run, which
 * the caller reads and passes to `checkInstallScriptFile`.
 */
export function checkManifest({ path, oid }, text, paths) {
  const manifest = parseJson(text.replace(/^\uFEFF/, ''));
  if (!manifest || typeof manifest !== 'object') {
    return { findings: [screeningFinding('note', 'manifest-unreadable', path, 'package.json is not valid JSON.', oid)], scripts: [] };
  }
  const findings = [];
  const scripts = new Set();
  for (const name of INSTALL_SCRIPTS) {
    const command = manifest.scripts?.[name];
    if (typeof command !== 'string' || !command.trim()) continue;
    // Keyed on the command, so an unrelated package.json edit keeps the operator's decision.
    findings.push(RISKY_COMMAND_RE.test(command)
      ? screeningFinding('hold', 'install-script-risky', path, `The ${name} script runs on install and downloads or evaluates code.`, `${name}:${command}`)
      : screeningFinding('note', 'install-script', path, `The ${name} script runs on install.`, `${name}:${command}`));
    for (const script of referencedScripts(command, path, paths)) scripts.add(script);
  }
  return { findings, scripts: [...scripts] };
}

export const checkInstallScriptFile = ({ path, oid }, text) => (DOWNLOADS_RE.test(text) && EXECUTES_RE.test(text)
  ? [screeningFinding('hold', 'install-script-risky', path, 'Runs on install. It reaches the network and starts programs.', oid)] : []);

/** Package-manager settings that redirect where packages come from or what runs them. */
export function checkRegistryConfig({ path, oid }, text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^[#;]/.test(line));
  const findings = [];
  const registries = lines.map(line => line.match(/^(?:@[^:\s]+:)?(?:registry|npmRegistryServer)["']?\s*[=:\s]\s*["']?([^"'\s]+)/i)?.[1]).filter(Boolean);
  if (registries.some(url => !DEFAULT_REGISTRY_RE.test(url))) {
    findings.push(screeningFinding('hold', 'package-registry', path, 'Installs packages from a registry other than npm or Yarn.', oid));
  }
  if (lines.some(line => /^(?:script-shell|node-options|git|shell)\s*=/i.test(line))) {
    findings.push(screeningFinding('hold', 'package-manager-command', path, 'Changes the program or options the package manager runs.', oid));
  }
  if (lines.some(line => /^(?:yarnPath|yarn-path|plugins|-\s*path)\b/i.test(line))) {
    findings.push(screeningFinding('note', 'package-manager-binary', path, 'Runs a package manager or plugin committed to the repository.', oid));
  }
  return findings;
}

/** Settings a coding agent loads on start. Harmless preferences pass; anything that can start a command holds. */
export const checkAgentConfig = ({ path, oid }, text) => (AGENT_COMMAND_RE.test(text)
  ? [screeningFinding('hold', 'agent-config', path, 'Agent settings that can start commands, hooks or MCP servers without asking.', oid)] : []);

const INSTRUCTED_COMMAND_RE = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iex|Invoke-Expression)\b|base64\s+(?:-d|-D|--decode)|\.ssh\/id_|\.aws\/credentials|Library\/Keychains/i;

/** Text an agent follows as instructions. The abuse guard reads it separately for manipulation. */
export function checkInstructionText({ path, oid }, text) {
  const findings = [];
  if (hiddenCodePointSummary(text.replace(/^\uFEFF/, '')) || invisibleClusterSummary(text)) {
    findings.push(screeningFinding('hold', 'hidden-text', path, 'Agent instructions that contain invisible characters.', oid));
  }
  if (INSTRUCTED_COMMAND_RE.test(text)) {
    findings.push(screeningFinding('hold', 'instructed-command', path, 'Agent instructions that name a credential file or a download-and-run command.', oid));
  }
  return findings;
}

const BIDI_CONTROLS = ['\u202A', '\u202B', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068'];
const DOCS = [':(exclude,glob)**/*.md', ':(exclude,glob)**/*.mdx', ':(exclude,glob)**/*.rst', ':(exclude,glob)**/*.txt'];
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'].map(name => `:(glob)**/${name}`);

/**
 * Whole-tree rules, as `git grep` arguments so one process reads each tree. The expressions are POSIX
 * ERE because a git build may lack PCRE. Prose is excluded where quoting the command is normal.
 */
export const TREE_TEXT_RULES = Object.freeze([
  {
    severity: 'hold', category: 'hidden-direction',
    detail: 'Contains text-direction characters that make code read differently from how it runs.',
    args: ['-F', ...BIDI_CONTROLS.flatMap(char => ['-e', char])], paths: [],
  },
  {
    severity: 'hold', category: 'decode-and-run',
    detail: 'Decodes hidden text and runs it.',
    args: ['-E', '-e', '(^|[^[:alnum:]_])(eval|Function|execSync|system)[[:space:]]*\\([^;]{0,60}(atob|b64decode|fromCharCode|base64|\'hex\'|"hex")',
      '-e', '(^|[^[:alnum:]_.])exec[[:space:]]*\\([^;]{0,60}b64decode',
      '-e', 'base64[[:space:]]+(-d|-D|--decode)[^|]*\\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|da)?sh([[:space:]]|$)'],
    paths: DOCS,
  },
  {
    // Naming such a file is ordinary in security code. Naming one and reaching the network is not.
    severity: 'hold', category: 'credential-access',
    detail: 'Names a private key, cloud credential, keychain or browser password file and also reaches the network.',
    args: ['-E', '--all-match',
      '-e', '\\.ssh/id_(rsa|ed25519|ecdsa)|\\.aws/credentials|Library/Keychains|login\\.keychain|(User Data|Google/Chrome)/Default/(Login Data|Cookies)',
      '-e', 'fetch[[:space:]]*\\(|https?\\.(get|request)|axios|XMLHttpRequest|WebSocket|requests\\.(get|post|put)|urlopen|(curl|wget)[[:space:]]|net\\.(connect|createConnection)|reqwest|http\\.(Post|Get|NewRequest)'],
    paths: DOCS,
  },
  {
    severity: 'hold', category: 'package-source',
    detail: 'The lockfile installs a package from a host other than the public registries or GitHub.',
    args: ['-E', '-e', '(resolved|tarball)"?:?[[:space:]]+"?(https?|git|ssh)[+:]', '--and', '--not',
      '-e', '(resolved|tarball)"?:?[[:space:]]+"?(https|git\\+https|git\\+ssh)://(git@)?(registry\\.npmjs\\.org|registry\\.yarnpkg\\.com|npm\\.jsr\\.io|codeload\\.github\\.com|github\\.com)/'],
    paths: LOCKFILES,
  },
  {
    severity: 'note', category: 'download-and-run',
    detail: 'Downloads a script and pipes it to a shell.',
    args: ['-E', '-e', '(curl|wget)[^|;]*\\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|da)?sh([[:space:]]|$)'],
    paths: DOCS,
  },
]);

export const heldFindings = (findings, allowed = []) => {
  const known = new Set(allowed);
  return findings.filter(({ severity, key }) => severity === 'hold' && !known.has(key));
};
