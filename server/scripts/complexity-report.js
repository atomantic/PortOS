import { lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parse } from '@babel/parser';
import { execFileSync } from '../lib/childProcess.js';
import { getFeatureArea } from '../lib/featureAreas.js';

const SOURCE_LIMIT = 20;
const TEST_LIMIT = 5;
const ERROR_LIMIT = 20;
const SOURCE_EXTENSION = /\.(?:js|jsx|mjs|cjs)$/i;
const EXCLUDED_DIRS = new Set([
  '.git', '.cache', '.next', 'node_modules', 'vendor', 'vendors', 'third_party', 'third-party',
  'dist', 'build', 'coverage', 'generated', '__generated__', 'migrations', 'db-migrations',
]);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const PROPERTIES = new Set(['Property', 'MethodDefinition', 'PropertyDefinition']);
const DECISIONS = new Set([
  'AssignmentPattern', 'CatchClause', 'ConditionalExpression', 'DoWhileStatement',
  'ForInStatement', 'ForOfStatement', 'ForStatement', 'IfStatement', 'LogicalExpression',
  'WhileStatement',
]);
const LOGICAL_ASSIGNMENTS = new Set(['&&=', '||=', '??=']);

function isDecision(node) {
  if (DECISIONS.has(node.type)) return true;
  if (node.type === 'SwitchCase') return node.test !== null;
  if (node.type === 'AssignmentExpression') return LOGICAL_ASSIGNMENTS.has(node.operator);
  if (node.type === 'CallExpression' || node.type === 'MemberExpression') return node.optional === true;
  return false;
}

function functionName(node, property) {
  if (property?.kind === 'constructor') return 'Constructor';
  const words = [];
  if (property?.static) words.push('static');
  if (property?.key.type === 'PrivateIdentifier') words.push('private');
  if (node.async) words.push('async');
  if (node.generator) words.push('generator');
  if (property) {
    words.push({ get: 'getter', set: 'setter' }[property.kind] ?? 'method');
  } else {
    if (node.type === 'ArrowFunctionExpression') words.push('arrow');
    words.push('function');
  }

  const key = property?.key;
  if (key?.type === 'PrivateIdentifier') words.push(`#${key.name}`);
  else if (key?.type === 'Identifier' && !property.computed) words.push(`'${key.name}'`);
  else if (key?.type === 'Literal') words.push(`'${key.value}'`);
  else if (node.id) words.push(`'${node.id.name}'`);

  const name = words.join(' ').replace(/\s+/g, ' ');
  return name[0].toUpperCase() + name.slice(1);
}

function arrowLocation(arrows, bodyStart) {
  let low = 0;
  let high = arrows.length;
  // The arrow immediately preceding the body belongs to this function, including
  // when the parameter list contains a nested arrow or the body is parenthesized.
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (arrows[middle].start < bodyStart) low = middle + 1;
    else high = middle;
  }
  return arrows[low - 1].loc.start;
}

function measure(source, path) {
  const { program, tokens } = parse(source, {
    sourceType: path.toLowerCase().endsWith('.cjs') ? 'commonjs' : 'module',
    plugins: ['estree', 'jsx'],
    tokens: true,
    attachComment: false,
  });
  const arrows = tokens.filter(token => token.type.label === '=>');
  const entries = [];

  function startScope(name, { line, column }) {
    const entry = { path, line, column: column + 1, name, score: 1 };
    entries.push(entry);
    return entry;
  }

  function visit(node, parent, scope) {
    // Class field values and static blocks are implicit functions. Computed
    // property keys execute in the enclosing scope.
    if (parent?.type === 'PropertyDefinition' && node === parent.value) {
      scope = startScope('Class field initializer', node.loc.start);
    }
    if (node.type === 'StaticBlock') {
      scope = startScope('Class static block', node.loc.start);
    }
    if (FUNCTIONS.has(node.type)) {
      const property = PROPERTIES.has(parent?.type) && node === parent.value ? parent : null;
      const location = property?.loc.start ?? (node.type === 'ArrowFunctionExpression'
        ? arrowLocation(arrows, node.body.start)
        : node.loc.start);
      scope = startScope(functionName(node, property), location);
    }
    if (scope && isDecision(node)) scope.score += 1;

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child?.type) visit(child, node, scope);
        }
      } else if (value?.type) {
        visit(value, node, scope);
      }
    }
  }

  visit(program, null, null);
  return entries;
}

function gitLines(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
}

function eligible(path) {
  return SOURCE_EXTENSION.test(path)
    && !path.split('/').some(part => EXCLUDED_DIRS.has(part))
    && !/\.(?:generated|min)\.(?:js|jsx|mjs|cjs)$/i.test(path);
}

function isTest(path) {
  return /(?:^|\/)(?:test|tests|__tests__|fixtures?|__fixtures__)(?:\/|$)/i.test(path)
    || /\.(?:test|spec|fixture)\.(?:js|jsx|mjs|cjs)$/i.test(path);
}

function compareEntries(a, b) {
  return b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    || a.line - b.line || a.column - b.column || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

function printSection(label, section, limit) {
  console.log(`${label}: ${section.scanned}/${section.files} files scanned; ${section.count} functions/initializers; top ${limit}`);
  const entries = section.entries;
  for (const entry of entries) console.log(`  ${String(entry.score).padStart(4)}  ${entry.path}:${entry.line}:${entry.column}  ${entry.name}`);
  if (!entries.length) console.log('  (none)');
}

function parseOptions(args) {
  const options = { excludes: [], dirs: [], limit: undefined, json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (!['--exclude', '--exclude-area', '--dir', '--limit'].includes(flag)) throw new Error(`unknown argument ${arg}`);
    const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
    if (!value || (equals < 0 && value.startsWith('--'))) {
      throw new Error(flag === '--exclude' ? '--exclude needs a glob' : `${flag} requires a value`);
    }
    if (flag === '--exclude') options.excludes.push(value);
    else if (flag === '--exclude-area') {
      const ids = value.split(',').filter(Boolean);
      if (!ids.length) throw new Error('--exclude-area requires a value');
      for (const id of ids) {
        const area = getFeatureArea(id);
        if (!area) throw new Error(`Unknown feature area: ${id}`);
        options.excludes.push(...area.codeGlobs);
      }
    } else if (flag === '--dir') {
      const dir = posix.normalize(value.replaceAll('\\', '/')).replace(/\/$/, '');
      if (posix.isAbsolute(dir) || dir === '..' || dir.startsWith('../') || /^[A-Za-z]:/.test(dir)) {
        throw new Error('--dir requires a repository-relative directory');
      }
      options.dirs.push(dir);
    } else {
      const limit = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit)) throw new Error('--limit requires a non-negative integer');
      options.limit = limit;
    }
  }
  return options;
}

function run() {
  const { dirs, excludes, limit, json } = parseOptions(process.argv.slice(2));
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const deleted = new Set(gitLines(root, ['ls-files', '--deleted', '-z']));
  const candidates = [...new Set(gitLines(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))]
    .filter(path => !deleted.has(path) && eligible(path))
    .filter(path => !dirs.length || dirs.some(dir => dir === '.' || path.startsWith(`${dir}/`))).sort();
  const paths = candidates.filter(path => !excludes.some(glob => posix.matchesGlob(path, glob)));
  const sections = {
    source: { files: 0, scanned: 0, count: 0, limit: limit ?? SOURCE_LIMIT, entries: [] },
    tests: { files: 0, scanned: 0, count: 0, limit: limit ?? TEST_LIMIT, entries: [] },
  };
  const failures = [];

  for (const path of paths) {
    const section = sections[isTest(path) ? 'tests' : 'source'];
    section.files += 1;
    try {
      // Git can track symlinks; never read through one into another tree.
      if (!lstatSync(join(root, path)).isFile()) {
        section.files -= 1;
        continue;
      }
      const entries = measure(readFileSync(join(root, path), 'utf8'), path);
      section.entries.push(...entries);
      section.count += entries.length;
      section.entries.sort(compareEntries);
      section.entries.splice(section.limit);
      section.scanned += 1;
    } catch (error) {
      if (error.loc) {
        failures.push(`${path}:${error.loc.line}:${error.loc.column + 1} Parsing error: ${error.message}`);
      } else {
        failures.push(`${path}: ${error.message}`);
      }
    }
  }

  if (json) {
    console.log(JSON.stringify({ ...sections, failures }, null, 2));
    if (failures.length) process.exitCode = 1;
    return;
  }
  console.log('Cyclomatic complexity: classic variant (report only; a score is not a finding)');
  console.log('Scope: tracked and unignored untracked JS/JSX/MJS/CJS; excludes generated, vendor, build and migration files. Other languages are not scanned.');
  if (excludes.length) console.log(`Excluded: ${candidates.length - paths.length} file(s) matching ${excludes.length} --exclude glob(s)`);
  printSection('Source', sections.source, sections.source.limit);
  printSection('Tests and fixtures', sections.tests, sections.tests.limit);
  if (failures.length) {
    console.error(`Scan incomplete: ${failures.length} error(s):`);
    for (const failure of failures.slice(0, ERROR_LIMIT)) console.error(`  scan error: ${failure}`);
    if (failures.length > ERROR_LIMIT) console.error(`  ... and ${failures.length - ERROR_LIMIT} more`);
    process.exitCode = 1;
  }
}

try {
  run();
} catch (error) {
  console.error(`Complexity scan failed: ${error.message}`);
  process.exitCode = 1;
}
