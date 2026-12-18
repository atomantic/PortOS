/** Match PM2 message heads to static stderr call sites in this checkout. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWorktreeGit } from '../../lib/gitWorktree.js';
import { findConsoleCalls } from '../lib/consoleCallScan.js';
import { parseGuardSource, REPO_ROOT } from '../lib/guardCorpus.js';

const STDERR_CALL = /\bconsole\s*\.\s*(?:warn|error)\s*\(/;
const STATIC_ARGUMENT = /^['"`]/;
const FIRST_LINE = /[\r\n]/;
const ALNUM = /[\p{L}\p{N}]/u;
const WORD = /\p{L}{3,}/u;
const SOURCE_PATHS = ['server', 'scripts', 'lib'].flatMap(dir =>
  ['js', 'mjs', 'cjs'].map(ext => `:(glob)${dir}/**/*.${ext}`));

function sourceCandidates() {
  const result = runWorktreeGit(REPO_ROOT, [
    'grep', '-F', '-l', '-z', '--no-textconv', '-e', 'console', '--',
    ...SOURCE_PATHS, ':(exclude)server/test', ':(exclude,glob)**/*.test.*',
  ], { encoding: 'utf8', windowsHide: true });
  if (result.status === 1 && !result.stderr) return [];
  if (result.status !== 0) throw new Error('Could not scan stderr call sites.');
  return result.stdout.split('\0').filter(Boolean);
}

/** A marker-only head with no word in the tail cannot identify one statement. */
function isBare(head, tail) {
  return !ALNUM.test(head) && !tail.some(part => WORD.test(part));
}

function staticParts(arg) {
  if (!STATIC_ARGUMENT.test(arg ?? '')) return [];
  try {
    const ast = parseGuardSource(`(${arg})`);
    if (ast.errors.length) return [];
    const { expression } = ast.program.body[0];
    if (expression.type === 'StringLiteral') return [expression.value];
    if (expression.type === 'TemplateLiteral') return expression.quasis.map(({ value }) => value.cooked);
  } catch {
    // Context-dependent expressions can be valid at the call site only.
  }
  return [];
}

/** True when a template's first interpolation precedes any alphanumeric text. */
export function isVariableFirstArg(arg) {
  const parts = staticParts(arg);
  return parts.length > 1 && !ALNUM.test(singleLineParts(parts).head);
}

function followsHead(message, head, tail) {
  let at = head.length;
  for (const part of tail) {
    at = message.indexOf(part, at);
    if (at === -1) return false;
    at += part.length;
  }
  return true;
}

function singleLineParts(parts) {
  const [start = '', ...tail] = parts;
  const initial = start.trimStart();
  const head = initial.split(FIRST_LINE, 1)[0];
  const later = [];
  if (head.length === initial.length) {
    for (const part of tail) {
      const firstLine = part.split(FIRST_LINE, 1)[0];
      if (firstLine) later.push(firstLine);
      if (firstLine.length !== part.length) break;
    }
  }
  return { head, tail: later };
}

export function indexStderrSources({ root = REPO_ROOT, files } = {}) {
  const heads = new Map();
  const variableFirst = [];
  for (const file of files ?? sourceCandidates()) {
    const source = readFileSync(join(root, file), 'utf8');
    if (!STDERR_CALL.test(source)) continue;
    for (const { method, line, args } of findConsoleCalls(source)) {
      if (method !== 'error' && method !== 'warn') continue;
      const parts = staticParts(args[0]);
      const { head, tail } = singleLineParts(parts);
      if (isVariableFirstArg(args[0])) variableFirst.push(`${file}:${line}`);
      if (!head.trim()) continue;
      const sites = heads.get(head) ?? [];
      sites.push({ location: `${file}:${line}`, tail });
      heads.set(head, sites);
    }
  }

  const prefixes = new Map();
  for (const head of [...heads.keys()].sort((a, b) => b.length - a.length)) {
    const bag = prefixes.get(head[0]) ?? [];
    bag.push(head);
    prefixes.set(head[0], bag);
  }
  const find = (body) => {
    const message = body.trimStart();
    const head = prefixes.get(message[0])?.find(candidate => message.startsWith(candidate));
    if (!head) return null;
    const sites = heads.get(head);
    // A shared prefix is common before a job ID. Static text later in the
    // template can narrow the candidates without ever printing interpolations.
    const matching = sites.filter(({ tail }) => followsHead(message, head, tail));
    const specific = matching.filter(({ tail }) => !isBare(head, tail));
    // A bare marker names no subsystem, so an unmatched head must not fall back
    // to sites: a variable-first site with a long static tail would win the sort.
    if (!specific.length && !ALNUM.test(head)) return { bare: true, candidates: sites.length };
    const specificity = ({ tail }) => tail.reduce((length, part) => length + part.length, 0);
    const pool = specific.length ? specific : sites;
    const max = Math.max(...pool.map(specificity));
    const locations = pool.filter(site => specificity(site) === max).map(({ location }) => location);
    return { head, locations };
  };
  find.variableFirst = variableFirst;
  return find;
}

/** Only names checked in with PortOS are safe to repeat in a shared report. */
export function publicPm2Names() {
  const config = readFileSync(join(REPO_ROOT, 'ecosystem.config.cjs'), 'utf8');
  return new Set([...config.matchAll(/^\s*name: ['"]([\w-]+)['"],/gm)].map(([, name]) => name));
}
