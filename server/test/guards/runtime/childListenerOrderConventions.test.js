/**
 * Rule: A spawned child (`spawn`, `pty.spawn`, `spawnDetached`, `spawnPreparedAgent`) bound to a name must attach `.on('error', …)`, `bufferChildExit(…)`, or `.onExit(…)` before the function's next `await`.
 * Fix: Move awaited work before the spawn, or attach the listener / call `bufferChildExit(child)` in the same tick.
 * What this guard cannot see:
 *   - Lexer-assisted (`lib/sourceScan.js`), not scope-aware: un-named spawns passed straight to a helper or chained (`spawn(…).on(…)`) are not tracked.
 *   - Walks out of `try`/`if`/loop blocks (skipping `catch`) but not out of object literals or callbacks.
 *   - Awaits inside nested `async` functions are skipped.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { join } from 'node:path';
import { matchBracket, parseCallbackAt } from '../../../lib/sourceScan.js';
import { blankLiterals } from '../../guardSources.js';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');

// `name = [await] [ns.]spawn|spawnDetached(`. `spawnSync` is excluded on purpose:
// it returns after the child exits and emits nothing.
const SPAWN_BINDING = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=\s*(?:await\s+)?(?:[A-Za-z_$][\w$]*\.)?(?:spawn|spawnDetached|spawnPreparedAgent)\s*\(/g;

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `[start, end)` of every nested async function body in `blanked`. */
function asyncBodySpans(blanked) {
  const spans = [];
  for (const match of blanked.matchAll(/\basync\b/g)) {
    // Arrow / `async function` spelling.
    const parsed = parseCallbackAt(blanked, match.index, blanked.length);
    if (parsed && blanked[parsed.start] === '{') {
      spans.push([parsed.start, parsed.start + parsed.text.length]);
      continue;
    }
    // Method spelling: `async name(params) {`.
    const method = /^async\s+[\w$]+\s*\(/.exec(blanked.slice(match.index, match.index + 200));
    if (!method) continue;
    const paramsEnd = matchBracket(blanked, match.index + method[0].length - 1);
    if (paramsEnd === -1) continue;
    const open = blanked.slice(paramsEnd).search(/\S/);
    if (open === -1 || blanked[paramsEnd + open] !== '{') continue;
    const end = matchBracket(blanked, paramsEnd + open);
    if (end !== -1) spans.push([paramsEnd + open, end]);
  }
  return spans;
}

/** Index of the `{` that opens the innermost block containing `pos`, or -1. */
function enclosingOpen(blanked, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i -= 1) {
    if (blanked[i] === '}') depth += 1;
    else if (blanked[i] === '{') {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/**
 * Whether the block opened at `open` is a control block of the SAME function
 * (`try`, `catch`, `finally`, `if`, `else`, loops) rather than a function body or
 * object literal. Returns 'try' for a try block so its catch clause can be skipped.
 */
function controlBlockKind(blanked, open) {
  const before = blanked.slice(0, open).trimEnd();
  if (/\btry$/.test(before)) return 'try';
  if (/\b(?:else|finally|do)$/.test(before)) return 'control';
  if (!before.endsWith(')')) return null;
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    if (before[i] === ')') depth += 1;
    else if (before[i] === '(') {
      depth -= 1;
      if (depth === 0) {
        return /\b(?:if|for|while|switch|catch)(?:\s+await)?\s*$/.test(before.slice(0, i)) ? 'control' : null;
      }
    }
  }
  return null;
}

/**
 * Index of the first `await` after `from` that belongs to the spawning function,
 * or -1 when none follows before the function body ends. Leaving a `try`/`if`/loop
 * block keeps scanning (the spawn is commonly bound inside a `try`), and a
 * `catch` clause is skipped: it only runs when the spawn itself threw.
 */
function nextAwait(blanked, from, spans) {
  let depth = 0;
  let scope = from;
  for (let i = from; i < blanked.length; i += 1) {
    // Only bodies that OPEN after the spawn are nested; the enclosing async
    // function itself starts before it and its awaits are the ones that count.
    const span = spans.find(([start, end]) => start >= from && i >= start && i < end);
    if (span) { i = span[1] - 1; continue; }
    const c = blanked[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth < 0) {
        const open = enclosingOpen(blanked, scope);
        const kind = open === -1 ? null : controlBlockKind(blanked, open);
        if (!kind) return -1;
        scope = open;
        depth = 0;
        const clause = kind === 'try' ? /^\s*catch\b\s*(?:\([^)]*\))?\s*\{/.exec(blanked.slice(i + 1)) : null;
        if (clause) i = matchBracket(blanked, i + clause[0].length) - 1;
      }
    } else if (c === 'a' && blanked.startsWith('await', i)
      && !/[\w$]/.test(blanked[i - 1] || '') && !/[\w$]/.test(blanked[i + 5] || '')) {
      return i;
    }
  }
  return -1;
}

/** End of the expression an `await` at `awaitIndex` operates on (the `;` or closing bracket). */
function awaitOperandEnd(blanked, awaitIndex) {
  let depth = 0;
  for (let i = awaitIndex + 5; i < blanked.length; i += 1) {
    const c = blanked[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth < 0) return i;
    } else if (c === ';' && depth === 0) return i;
  }
  return blanked.length;
}

/** Every spawned-child binding in one file's source that awaits before wiring a terminal listener. */
export function findLateChildListeners(src) {
  const views = blankLiterals(src, { includeCommentOnly: true });
  return lateChildListeners(views, [...views.blanked.matchAll(SPAWN_BINDING)]);
}

function lateChildListeners({ code, blanked }, bindings) {
  if (bindings.length === 0) return [];
  // `code` keeps literal text, so `'error'` is still readable; `blanked` is what
  // await/bracket walks use.
  const spans = asyncBodySpans(blanked);
  const offenders = [];
  for (const match of bindings) {
    const name = match[1];
    const callEnd = matchBracket(blanked, match.index + match[0].length - 1);
    if (callEnd === -1) continue;
    const awaitAt = nextAwait(blanked, callEnd, spans);
    if (awaitAt === -1) continue;
    const window = code.slice(callEnd, awaitOperandEnd(blanked, awaitAt));
    const n = escapeRe(name);
    const attached = new RegExp(
      `\\b${n}\\.(?:on|once|addListener|prependListener)\\(\\s*['"\`]error['"\`]`
      + `|\\bbufferChildExit\\(\\s*${n}\\b`
      + `|\\b${n}\\.onExit\\(`,
    ).test(window);
    if (attached) continue;
    const line = blanked.slice(0, match.index).split('\n').length;
    const awaited = blanked.slice(awaitAt, awaitOperandEnd(blanked, awaitAt)).replace(/\s+/g, ' ').trim();
    offenders.push(`line ${line}: ${name} is awaited past (${awaited.slice(0, 80)}) before an error/exit listener`);
  }
  return offenders;
}

let files;
const trackedServerSources = () => files ??= trackedFiles(SERVER_ROOT, ['*.js', '*.mjs', '*.cjs']).filter((f) => f && !f.includes('.test.'));

let treeScan;
function scanTree() {
  if (treeScan) return treeScan;
  const start = performance.now();
  let readMs = 0;
  let lexMs = 0;
  let analysisMs = 0;
  let candidates = 0;
  let slowest = { file: 'none', ms: 0, bytes: 0 };
  const sites = [];
  const violations = [];
  for (const file of trackedServerSources()) {
    const readStart = performance.now();
    const src = readText(join(SERVER_ROOT, file));
    readMs += performance.now() - readStart;
    // Any binding the lexer can recognize necessarily contains this token.
    if (!/spawn(?:Detached|PreparedAgent)?(?![\w$])/.test(src)) continue;
    candidates += 1;
    const lexStart = performance.now();
    const views = blankLiterals(src, { includeCommentOnly: true });
    const elapsed = performance.now() - lexStart;
    lexMs += elapsed;
    if (elapsed > slowest.ms) slowest = { file, ms: elapsed, bytes: Buffer.byteLength(src) };
    const analysisStart = performance.now();
    const bindings = [...views.blanked.matchAll(SPAWN_BINDING)];
    // Retain the recognition case's raw-source condition as well as its lexer match.
    if (bindings.length > 0 && /\b(?:spawn|spawnDetached|spawnPreparedAgent)\s*\(/.test(src)) sites.push(file);
    for (const hit of lateChildListeners(views, bindings)) violations.push(`server/${file} ${hit}`);
    analysisMs += performance.now() - analysisStart;
  }
  treeScan = { sites, violations };
  if (process.env.CI || process.env.PORTOS_SOURCE_SCAN_PROFILE) {
    process.stdout.write(`🔎 child-listener scan: files=${files.length} candidates=${candidates} read=${readMs.toFixed(1)}ms lex=${lexMs.toFixed(1)}ms analysis=${analysisMs.toFixed(1)}ms total=${(performance.now() - start).toFixed(1)}ms slowestLexer=${slowest.file}:${slowest.bytes}B:${slowest.ms.toFixed(1)}ms\n`);
  }
  return treeScan;
}

afterAll(() => { treeScan = undefined; files = undefined; });

describe('spawned children get a terminal listener before the next await (#11761)', () => {
  it('scans the server tree, every module extension included', () => {
    const files = trackedServerSources();
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((f) => f.endsWith('.mjs'))).toBe(true);
  });

  it('still recognizes the spawn sites it is meant to guard', () => {
    // Without this the scan below could go vacuously green after a refactor
    // renames the spawn helpers.
    const { sites } = scanTree();
    expect(sites).toEqual(expect.arrayContaining([
      'cos-runner/spawnCliRoute.js',
      'services/imageGen/local.js',
      'services/videoGen/spawnWatch.js',
      'services/videoGen/metalWatchdog.js',
    ]));
  });

  it('has no spawn whose listener waits behind an await', () => {
    const { violations } = scanTree();
    expect(
      violations,
      'These children are spawned and then the function awaits before any error/exit listener is '
      + 'attached. Node reports a failed spawn on process.nextTick and a fast-dying child exits '
      + 'during the await: an unlistened `error` throws and kills the process, an unlistened '
      + '`close` strands the job running (#4617, #5655, #5791, #11761).\n'
      + 'Fix: do the awaited work BEFORE the spawn, or call `bufferChildExit(child)` (videoGen/'
      + 'generateVideoHelpers.js) in the same tick and replay its result once the real handlers are on.\n'
      + `Offenders:\n  ${violations.join('\n  ')}`,
    ).toEqual([]);
  });
});

// Guards the guard: if the recognizer stops seeing the broken shape, the scan
// above goes green and the bug class walks straight back in.
describe('the child-listener-order recognizer', () => {
  it('flags the pre-fix CoS Runner /spawn shape', () => {
    expect(findLateChildListeners(`
      const claudeProcess = spawn(cmd, args, { cwd });
      const agent = {
        process: claudeProcess,
        securityScan: await securityScans.read(agentId),
      };
      claudeProcess.on('error', (err) => {});
    `)).toHaveLength(1);
  });

  it('flags the pre-fix /spawn-tui shape (pty.spawn, exit subscribed after the read)', () => {
    expect(findLateChildListeners(`
      tuiProcess = pty.spawn(ptyCommand, ptyArgs, { cwd });
      const agent = { securityScan: await securityScans.read(agentId) };
      tuiProcess.onExit(handler);
    `)).toHaveLength(1);
  });

  it('flags the pre-fix local image shape (handoff awaited before listeners)', () => {
    expect(findLateChildListeners(`
      try {
        proc = spawn(bin, args, opts);
        activeProcess = proc;
        await heavyClaim.handoffTo?.(proc.pid);
      } catch (err) { throw err; }
      proc.on('error', onError);
    `)).toHaveLength(1);
  });

  it('flags a spawnDetached result that waits and a member-bound child', () => {
    expect(findLateChildListeners(`
      firstProc = await spawnDetached(bin, args);
      await claim.handoffTo(firstProc.pid);
      firstProc.on('error', onError);
    `)).toHaveLength(1);
    expect(findLateChildListeners(`
      state.child = spawn(bin);
      await prepare();
      state.child.on('error', onError);
    `)).toHaveLength(1);
  });

  it('reports a binding when a comment separates the callee from its arguments', () => {
    expect(findLateChildListeners([
      'const child = pty.spawn /* start the child */ (cmd);',
      'await prepare();',
      'child.onExit(handler);',
    ].join('\n'))).toEqual([
      'line 1: child is awaited past (await prepare()) before an error/exit listener',
    ]);
  });

  it('walks out of a try block but skips its catch clause', () => {
    expect(findLateChildListeners(`
      try {
        child = spawn(bin);
      } catch (err) {
        await cleanup();
        throw err;
      }
      child.on('error', onError);
    `)).toEqual([]);
    expect(findLateChildListeners(`
      try {
        child = spawn(bin);
      } catch (err) {
        throw err;
      }
      await prepare();
      child.on('error', onError);
    `)).toHaveLength(1);
  });

  it('treats an unrelated error listener on another object as no listener', () => {
    expect(findLateChildListeners(`
      const child = spawn(bin);
      other.on('error', noop);
      await prepare();
      child.on('error', onError);
    `)).toHaveLength(1);
  });

  it('accepts a listener, bufferChildExit or onExit attached before the await', () => {
    expect(findLateChildListeners(`
      const child = spawn(bin);
      child.on('error', onError);
      await prepare();
    `)).toEqual([]);
    expect(findLateChildListeners(`
      proc = spawn(bin);
      const take = bufferChildExit(proc, { bufferOutput: true });
      await heavyClaim.handoffTo?.(proc.pid);
    `)).toEqual([]);
    expect(findLateChildListeners(`
      const pty1 = pty.spawn(cmd, args);
      pty1.onExit(handler);
      await prepare();
    `)).toEqual([]);
    expect(findLateChildListeners(`
      const child = spawn(bin);
      child.once("error", onError);
      await prepare();
    `)).toEqual([]);
  });

  it('accepts a listener attached inside the first await operand', () => {
    expect(findLateChildListeners(`
      const child = spawn(bin);
      await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
    `)).toEqual([]);
  });

  it('accepts a spawn with no await after it in its block', () => {
    expect(findLateChildListeners(`
      async function run() {
        await prepare();
        const child = spawn(bin);
        child.stdout.on('data', onData);
        child.on('error', onError);
      }
      async function other() { await somethingElse(); }
    `)).toEqual([]);
  });

  it('ignores awaits inside a nested async function and in comments or strings', () => {
    expect(findLateChildListeners(`
      const child = spawn(bin);
      // await prepare();
      const note = 'await prepare()';
      const later = async () => { await prepare(); };
      child.on('error', onError);
    `)).toEqual([]);
  });

  it('does not treat spawnSync or a plain assignment named like spawn as a spawn', () => {
    expect(findLateChildListeners(`
      const result = spawnSync(bin);
      const respawn = respawnCount + 1;
      await prepare();
    `)).toEqual([]);
  });
});
