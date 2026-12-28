/**
 *  Shared slashdo rendering and immutable prompt bundles for CoS agents.
 *
 * Shared slashdo renderer adapter: `loadSlashdoBundle(cmd, {stripFrontmatter, skipIncludes, defer})`
 * returns an entrypoint and supporting files using the bundled transformer; `loadSlashdoFile` returns
 * a self-contained command; `loadSlashdoLib` expands explicit reads for legacy recipes without
 * traversing see-also links. `writeResolvedSlashdoBody(cmd, body, {files})` stages immutable
 * content-addressed bundles under `PATHS.slashdoResolved`, with relative library paths and the
 * entrypoint written last. Missing required references fail dispatch rather than silently removing
 * workflow gates.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { atomicWrite } from './fileCore.js';
import { tryReadFile } from './jsonIo.js';
import { PATHS } from './paths.js';

const DEFAULT_SLASHDO_DIR = join(import.meta.dirname, '../../lib/slashdo');
const commandCache = new Map();
const libCache = new Map();
const stagedBodies = new Set();
const delegateIndexes = new Map();
const isBareName = name => typeof name === 'string'
  && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
const normalizedSkips = names => [...new Set(Array.isArray(names)
  ? names.filter(name => typeof name === 'string' && name) : [])].sort();

async function renderBundle(content, options, slashdoDir = DEFAULT_SLASHDO_DIR) {
  // Load only when a command is requested; an uninitialized submodule must not
  // prevent unrelated server modules from loading. Slashdo owns reference and
  // conditional semantics for installed skills and embedded prompts alike.
  const { default: transformer } = await import(pathToFileURL(join(slashdoDir, 'src/transformer.js')).href);
  const bundle = transformer.buildPromptBundle(content, join(slashdoDir, 'lib'), options);
  if (!options.defer) return bundle;
  // Embedded slashdo emits shell asset paths relative to the workflow root.
  // Supporting markdown lives inside lib/, alongside those assets; normalize
  // only shipped shell references there so the caller's containing-file rule
  // resolves to a real file, not lib/lib/runner.sh. Keep entrypoint paths and
  // the executable bytes unchanged.
  const files = Object.fromEntries(Object.entries(bundle.files).map(([name, text]) => [name,
    name.endsWith('.md')
      ? text.replace(/(?<![\w./-])lib\/([A-Za-z0-9._-]+\.sh)(?![\w.-])/g,
        (reference, asset) => Object.hasOwn(bundle.files, asset) ? `./${asset}` : reference)
      : text,
  ]));
  return { ...bundle, files };
}

/**
 * Load a command and its supporting files. Deferred bodies reference lib/*.md;
 * children reference siblings. Read/staging failures propagate so a missing
 * required procedure cannot silently turn into an invocation-only dispatch.
 * Missing top-level commands return null, matching the existing loader contract.
 */
export async function loadSlashdoBundle(commandName, {
  stripFrontmatter = false, skipIncludes = [], defer = true, slashdoDir = DEFAULT_SLASHDO_DIR,
} = {}) {
  if (!isBareName(commandName)) return null;
  const skips = normalizedSkips(skipIncludes);
  const cacheKey = JSON.stringify([slashdoDir, commandName, stripFrontmatter, skips, defer]);
  if (commandCache.has(cacheKey)) return commandCache.get(cacheKey);
  let content = await tryReadFile(join(slashdoDir, 'commands/do', `${commandName}.md`));
  if (!content) return null;
  if (stripFrontmatter) content = content.replace(/^---[\s\S]*?---\s*/, '');
  const bundle = await renderBundle(content, { skipIncludes: skips, teams: false, defer }, slashdoDir);
  commandCache.set(cacheKey, bundle);
  return bundle;
}

/** Self-contained command for consumers without file tools. */
export async function loadSlashdoFile(commandName, options = {}) {
  const bundle = await loadSlashdoBundle(commandName, { ...options, defer: false });
  return bundle?.body ?? null;
}

/**
 * Library recipe for legacy inline callers. Follow explicit includes/reads only:
 * expanding see-also links pulls unrelated reviewer workflows into sanitized
 * recipes and multiplies their context. Commands use the complete graph above.
 */
export async function loadSlashdoLib(libName, { teams = false, slashdoDir = DEFAULT_SLASHDO_DIR } = {}) {
  if (!isBareName(libName)) return null;
  const cacheKey = JSON.stringify([slashdoDir, libName, teams]);
  if (libCache.has(cacheKey)) return libCache.get(cacheKey);
  const content = await tryReadFile(join(slashdoDir, 'lib', `${libName}.md`));
  const body = content ? (await renderBundle(content, { teams, defer: false, followReferences: false }, slashdoDir)).body : null;
  libCache.set(cacheKey, body);
  return body;
}

/**
 * Stage a resolved body and optional supporting files. Content-addressed paths
 * keep an already-dispatched run stable across submodule updates and different
 * reviewer selections. Publish the entrypoint only after every reference exists.
 */
export async function writeResolvedSlashdoBody(commandName, body, { files = {} } = {}) {
  if (!body || !isBareName(commandName)) return null;
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  for (const [name, content] of entries) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:md|sh)$/.test(name) || typeof content !== 'string') {
      throw new Error('Invalid slashdo supporting file');
    }
  }
  const digest = createHash('sha256').update(JSON.stringify([body, entries])).digest('hex');
  const directory = join(PATHS.slashdoResolved, `${commandName}-${digest}`);
  const filePath = entries.length ? join(directory, 'workflow.md') : `${directory}.md`;
  if (stagedBodies.has(filePath)) return filePath;
  for (const [name, content] of entries) {
    await atomicWrite(join(directory, 'lib', name), content);
  }
  await atomicWrite(filePath, body);
  stagedBodies.add(filePath);
  return filePath;
}


/** Discover only upstream commands actually shipped by this PortOS revision. */
async function bundledCommandNames(slashdoDir) {
  return (await readdir(join(slashdoDir, 'commands/do')))
    .filter(name => name.endsWith('.md') && isBareName(name.slice(0, -3)))
    .map(name => name.slice(0, -3)).sort();
}

/**
 * A root slashdo command can delegate to another command (e.g. next → pr).
 * Stage the referenced closure once, with each procedure's own relative library
 * files. Only a small index is disclosed to the agent, and only when it needs
 * another command. Nested flags are not known yet, so don't prune their roles.
 */
export async function stageSlashdoDelegateIndex(command, { slashdoDir = DEFAULT_SLASHDO_DIR } = {}) {
  if (!isBareName(command)) return null;
  const key = JSON.stringify([slashdoDir, command]);
  if (delegateIndexes.has(key)) return delegateIndexes.get(key);
  const work = (async () => {
    const known = new Set(await bundledCommandNames(slashdoDir));
    const { default: transformer } = await import(pathToFileURL(join(slashdoDir, 'src/transformer.js')).href);
    const visited = new Set();
    const pending = [command];
    const enqueued = new Set(pending);
    const entries = [];
    while (pending.length) {
      const name = pending.shift();
      if (visited.has(name)) continue;
      visited.add(name);
      const bundle = await loadSlashdoBundle(name, { stripFrontmatter: true, slashdoDir });
      if (!bundle?.body) throw new Error(`Bundled slashdo delegate unavailable: ${name}`);
      for (const content of [bundle.body, ...Object.values(bundle.files)]) {
        // Reuse the installer's canonical path and sibling-link detection.
        // Also cover literal slashdo invocations in execution instructions.
        const referenced = transformer.extractCommandDependencies(content, known);
        for (const match of content.matchAll(/\bdo:([a-z0-9-]+)/g)) {
          if (known.has(match[1])) referenced.add(match[1]);
        }
        for (const delegate of referenced) {
          if (!enqueued.has(delegate)) {
            enqueued.add(delegate);
            pending.push(delegate);
          }
        }
      }
      if (name === command) continue;
      const path = await writeResolvedSlashdoBody(name, bundle.body, { files: bundle.files });
      if (!path) throw new Error(`Could not stage slashdo delegate: ${name}`);
      entries.push(`- /do:${name}: \`${path}\``);
    }
    if (!entries.length) return null;
    const index = ['# Pinned slashdo delegation entrypoints', 'Read only the selected procedure and pass the original delegated arguments. Resolve each supporting path relative to the file containing it; invoke shell assets using the resolved absolute path without changing the managed repository working directory. For native Xcode validation, use the delegated procedure pinned native-xcode.sh asset and set SLASHDO_NATIVE_XCODE to its resolved absolute path for repository validation entrypoints supporting that override. If the pinned helper cannot be resolved, report native validation blocked rather than using raw xcodebuild or another installed helper. Preserve the repository gate. Do not load installed workflow files, even when the procedure names an installed path.', ...entries.sort()].join('\n');
    return writeResolvedSlashdoBody('slashdo-delegates', index);
  })();
  delegateIndexes.set(key, work);
  try {
    return await work;
  } catch (err) {
    delegateIndexes.delete(key);
    throw err;
  }
}

/** A managed Claude session doesn't need discovery descriptions for installed
 * slashdo commands. Keep explicit provider settings and existing skill choices
 * untouched; this is an optional launch-only optimization, not a permission gate.
 */
export async function managedClaudeSlashdoArgs(args = [], {
  workspaceDir, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  slashdoDir = DEFAULT_SLASHDO_DIR,
} = {}) {
  if (!Array.isArray(args)) return args;
  if (args.some(arg => ['--settings', '--bare', '--disable-slash-commands'].some(flag => arg === flag || arg.startsWith(`${flag}=`)))) return args;
  try {
    const filenames = await bundledCommandNames(slashdoDir);
    const settingsPaths = [join(configDir || join(homedir(), '.claude'), 'settings.json')];
    if (workspaceDir) settingsPaths.push(join(workspaceDir, '.claude/settings.json'), join(workspaceDir, '.claude/settings.local.json'));
    const configured = new Set();
    for (const filename of settingsPaths) {
      let raw;
      try {
        raw = await readFile(filename, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const name of Object.keys(JSON.parse(raw).skillOverrides || {})) configured.add(name);
    }
    const names = filenames.map(name => `do:${name}`).filter(name => !configured.has(name));
    if (!names.length) return args;
    const skillOverrides = Object.fromEntries(names.map(name => [name, 'user-invocable-only']));
    return [...args, '--settings', JSON.stringify({ skillOverrides })];
  } catch (err) {
    console.log(`⚠️ Skipping optional managed Claude skill visibility: ${err.code || err.name}`);
    return args;
  }
}
