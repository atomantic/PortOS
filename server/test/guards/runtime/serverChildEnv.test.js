import { expect, it } from 'vitest';
import { parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { collectServerSources, readServerSource } from '../../guardSources.js';

const CHILD_CALLS = new Set([
  'spawn', 'spawnSync', 'spawnImpl', 'fork', 'exec', 'execSync', 'execAsync',
  'execFile', 'execFileSync', 'execFileAsync', 'safeChildProcessOptions',
  'bufferedSpawn', 'bufferedSpawnOrThrow', 'runStreamingCommand', 'runCliBounded',
  'spawnDetached', 'spawnDetachedWithReservation', 'startGit', 'execGit', 'execGitSafe',
]);

const name = (node) => node?.name ?? node?.value ?? node?.property?.name;
const rawProcessEnv = (node) => (
  node?.type === 'MemberExpression' && node.object.name === 'process' && name(node.property) === 'env'
);

const RAW_ENV_EXCEPTIONS = new Map([
  // This supervisor receives the scanner's already projected env over its own launch boundary.
  ['cos-runner/securityScanChild.js: withSpawnCwdEnv(process.env, cwd || process.cwd())', 'Forward the dedicated scanner launch environment.'],
  ['lib/detachedLauncher.js: { ...process.env, PORTOS_DATA_ROOT: PATHS.installRoot }', 'Start the fixed PortOS database transfer coordinator with its server configuration.'],
  ['services/autonomousJobs/execution.js: childEnv', 'Honor user-configured shell jobs that can invoke local tools and AI CLIs with ambient credentials.'],
  ['services/databaseMaintenanceCutover.js: env', 'Evaluate the local ecosystem with the same configuration as the replacement PortOS process.'],
  ['services/repoCleanupObservation.js: env', 'Tracked by #27648, which updates both Git observation environments.'],
]);

function rawChildEnvs(source) {
  const calls = [];
  const scopes = [];
  const bindings = new Map();
  const within = (node, scope) => node.start >= scope.start && node.end <= scope.end;
  walkBabelAst(parseGuardSource(source), (node) => {
    if (node.type === 'Program' || node.type === 'BlockStatement' || node.params) scopes.push(node);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const values = bindings.get(node.id.name) ?? [];
      const scope = scopes.findLast(scope => within(node, scope));
      values.push({ scope, value: node.init });
      bindings.set(node.id.name, values);
    }
    if (node.type === 'CallExpression' && CHILD_CALLS.has(name(node.callee))) calls.push(node);
  });

  // Follow simple local aliases. Leave parameters and returned environments to
  // the corresponding helper's child call or explicit options builder.
  const resolve = (node) => {
    const binding = bindings.get(node.name)?.findLast(({ scope, value }) => (
      value.end < node.start && within(node, scope)
    ));
    return binding?.value;
  };

  const isRawEnvironment = (node) => {
    if (rawProcessEnv(node)) return true;
    if (node?.type === 'Identifier') return isRawEnvironment(resolve(node));
    if (node?.type === 'ObjectExpression') {
      return node.properties.some(property => property.type === 'SpreadElement' && isRawEnvironment(property.argument));
    }
    if (node?.type === 'LogicalExpression') return isRawEnvironment(node.left) || isRawEnvironment(node.right);
    if (node?.type === 'ConditionalExpression') return isRawEnvironment(node.consequent) || isRawEnvironment(node.alternate);
    if (node?.type === 'CallExpression' && name(node.callee) === 'withSpawnCwdEnv') return isRawEnvironment(node.arguments[0]);
    return false;
  };

  const exposedEnvs = (node) => {
    if (node?.type === 'Identifier') return exposedEnvs(resolve(node));
    if (node?.type !== 'ObjectExpression') return [];
    return node.properties.flatMap((property) => {
      if (property.type === 'SpreadElement') return exposedEnvs(property.argument);
      return name(property.key) === 'env' && isRawEnvironment(property.value) ? [property.value] : [];
    });
  };

  return [...new Set(calls.flatMap(call => call.arguments.flatMap(exposedEnvs)))].map((node) => ({
    line: source.slice(0, node.start).split('\n').length,
    expression: source.slice(node.start, node.end).replace(/\s+/g, ' '),
  }));
}

it('rejects raw process.env when passed to a child', () => {
  const source = [
    "spawn('tool', [], { env: process.env });",
    "execFile('tool', [], { env: { ...process['env'], LC_ALL: 'C' } });",
    "const env = { ...process.env, MODE: 'batch' };",
    "const options = { env };",
    "bufferedSpawn('tool', [], options);",
    "spawn('tool', [], { env: withSpawnCwdEnv(process.env, cwd) });",
    "spawn('tool', [], { env: withoutServerSecretsEnv(process.env) });",
    "spawn('tool', [], { env: { PGPASSWORD: process.env.PGPASSWORD } });",
    "lookup({ env: process.env });",
  ].join('\n');
  expect(rawChildEnvs(source).map(({ line }) => line)).toEqual([1, 2, 4, 6]);
});

it('requires subprocesses to use the scrubbed default or a purpose-built environment', () => {
  const offenders = collectServerSources().flatMap((file) => {
    if (file.startsWith('test/') || /\.test[./]|\.testFixtures\./.test(file)) return [];
    const source = readServerSource(file);
    if (!/\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/.test(source)) return [];
    return rawChildEnvs(source)
      .filter(({ expression }) => !RAW_ENV_EXCEPTIONS.has(`${file}: ${expression}`))
      .map(({ line, expression }) => `${file}:${line} ${expression}`);
  });
  expect(offenders, 'Remove ambient server secrets before supplying a child environment').toEqual([]);
});
