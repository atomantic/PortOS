import { expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { collectServerSources, readServerSource } from '../../guardSources.js';

const CHILD_CALLS = new Set([
  'spawn', 'spawnSync', 'spawnImpl', 'fork', 'exec', 'execSync', 'execAsync',
  'execFile', 'execFileSync', 'execFileAsync', 'safeChildProcessOptions',
  'bufferedSpawn', 'bufferedSpawnOrThrow', 'runStreamingCommand', 'runCliBounded',
  'spawnDetached', 'spawnDetachedWithReservation', 'startGit', 'execGit', 'execGitSafe',
  'commandOutput', 'execGh', 'execGlab', 'runGitHubCli', 'runFfmpegProcess',
  'runInstallSteps', 'runGenerateSubprocess',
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
]);

const TEST_SOURCE = /\.test[./]|\.testFixtures\./;
// Sidecars run beside the server under the same ambient environment, so their production sources are scanned too.
const SIDECAR_ROOTS = ['browser', 'autofixer'];

// Keys are server-relative for server/ and repo-relative for the sidecars.
function productionSources() {
  const server = collectServerSources()
    .filter((file) => !file.startsWith('test/') && !TEST_SOURCE.test(file))
    .map((file) => ({ key: file, source: readServerSource(file) }));
  const sidecars = guardCorpus().tracked(SIDECAR_ROOTS)
    .filter((file) => /\.m?js$/.test(file) && !file.split('/').includes('node_modules') && !TEST_SOURCE.test(file))
    .map((file) => ({ key: file, source: guardCorpus().read(file) }));
  return [...server, ...sidecars];
}

function rawChildEnvs(source) {
  const calls = [];
  const scopes = [];
  const bindings = new Map();
  const within = (node, scope) => node.start >= scope.start && node.end <= scope.end;
  const bind = (node, target, value) => {
    const values = bindings.get(target.name) ?? [];
    values.push({ scope: scopes.findLast(scope => within(node, scope)), value });
    bindings.set(target.name, values);
  };
  walkBabelAst(parseGuardSource(source), (node) => {
    if (node.type === 'Program' || node.type === 'BlockStatement' || node.params) scopes.push(node);
    if (node.type === 'VariableDeclarator' && node.init) {
      // A rest element keeps every key the pattern did not name, so `{ TZ, ...env } = process.env` binds the whole environment.
      const targets = node.id.type === 'ObjectPattern'
        ? node.id.properties.filter(property => property.type === 'RestElement').map(property => property.argument)
        : [node.id];
      for (const target of targets.filter(id => id.type === 'Identifier')) bind(node, target, node.init);
    }
    // Parameter and destructuring defaults: `(env = process.env)`, `({ env = process.env } = {})`.
    if (node.type === 'AssignmentPattern' && node.left.type === 'Identifier') bind(node, node.left, node.right);
    if (node.type === 'CallExpression') calls.push(node);
  });

  // Follow simple local aliases and defaults. Leave caller-supplied parameters and
  // returned environments to the corresponding helper's child call or options builder.
  const resolve = (node) => {
    const binding = bindings.get(node.name)?.findLast(({ scope, value }) => (
      value.end < node.start && within(node, scope)
    ));
    return binding?.value;
  };

  const isChildCall = ({ callee }) => {
    if (CHILD_CALLS.has(name(callee))) return true;
    const wrapper = callee.type === 'Identifier' ? resolve(callee) : callee;
    return wrapper?.type === 'CallExpression' && name(wrapper.callee) === 'promisify'
      && CHILD_CALLS.has(name(wrapper.arguments[0]));
  };

  const isRawEnvironment = (node) => {
    if (rawProcessEnv(node)) return true;
    if (node?.type === 'Identifier') return isRawEnvironment(resolve(node));
    if (node?.type === 'ObjectExpression') {
      return node.properties.some(property => property.type === 'SpreadElement' && isRawEnvironment(property.argument));
    }
    if (node?.type === 'LogicalExpression') return isRawEnvironment(node.left) || isRawEnvironment(node.right);
    if (node?.type === 'ConditionalExpression') return isRawEnvironment(node.consequent) || isRawEnvironment(node.alternate);
    if (node?.type === 'CallExpression' && ['withSpawnCwdEnv', 'applyOwnedTemp'].includes(name(node.callee))) {
      return isRawEnvironment(node.arguments[0]);
    }
    return false;
  };

  const exposedEnvs = (node) => {
    if (node?.type === 'Identifier') return exposedEnvs(resolve(node));
    // A conditional spread such as `...(cond ? { env } : {})` or `...(cond && { env })` exposes its env.
    if (node?.type === 'ConditionalExpression') return [...exposedEnvs(node.consequent), ...exposedEnvs(node.alternate)];
    if (node?.type === 'LogicalExpression') return [...exposedEnvs(node.left), ...exposedEnvs(node.right)];
    if (node?.type !== 'ObjectExpression') return [];
    return node.properties.flatMap((property) => {
      if (property.type === 'SpreadElement') return exposedEnvs(property.argument);
      return name(property.key) === 'env' && isRawEnvironment(property.value) ? [property.value] : [];
    });
  };

  return [...new Set(calls.filter(isChildCall).flatMap(call => call.arguments.flatMap(exposedEnvs)))].map((node) => ({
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

it('binds the rest element of a destructured process.env', () => {
  const source = [
    "const { TZ: _processZone, ...env } = process.env;",
    "spawn('tool', [], { env });",
    "const { TZ: _scrubbedZone, ...scrubbed } = withoutServerSecretsEnv();",
    "spawn('tool', [], { env: scrubbed });",
  ].join('\n');
  expect(rawChildEnvs(source)).toEqual([{ line: 2, expression: 'env' }]);
});

it('rejects a raw environment threaded through applyOwnedTemp inside a conditional spread', () => {
  const source = [
    "spawn(browser, args, safeChildProcessOptions({ ...(temp ? { env: applyOwnedTemp(process.env, temp) } : {}) }));",
    "spawn(browser, args, safeChildProcessOptions({ ...(temp ? { env: applyOwnedTemp(withoutServerSecretsEnv(), temp) } : {}) }));",
  ].join('\n');
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression: 'applyOwnedTemp(process.env, temp)' }]);
});

it.each([
  ["runInstallSteps({ env: { ...process.env } });", '{ ...process.env }'],
  ["runGenerateSubprocess({ command, env: process.env });", 'process.env'],
  ["const execute = promisify(execFile); execute('tool', [], { env: { ...process.env } });", '{ ...process.env }'],
  ["const execute = util.promisify(exec); execute('tool', { env: process.env });", 'process.env'],
  ["commandOutput('tool', [], { env: { ...process.env } });", '{ ...process.env }'],
  ["execGh(['api'], 1000, { env: { ...process.env, GH_HOST: 'github.com' } });", "{ ...process.env, GH_HOST: 'github.com' }"],
  ["execGlab(['api'], cwd, 1000, { env: process.env });", 'process.env'],
  ["runGitHubCli(['api'], 1000, { env: { ...process.env } });", '{ ...process.env }'],
])('rejects raw child environments in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it.each([
  ["spawn('tool', [], { ...(process.env.DEBUG && { env: process.env }) });", 'process.env'],
  ["const env = flag ? { ...process.env } : undefined; spawn('tool', [], { shell: false, ...(env && { env }) });", 'env'],
  ["spawn('tool', [], { ...(flag ? { env: process.env } : {}) });", 'process.env'],
  ["function run(cmd, env = process.env) { return execFile(cmd, [], { env }); }", 'env'],
  ["const run = ({ env = process.env } = {}) => spawn('tool', [], { env: { ...env } });", '{ ...env }'],
])('rejects a conditional or defaulted raw environment in %s', (source, expression) => {
  expect(rawChildEnvs(source)).toEqual([{ line: 1, expression }]);
});

it('requires subprocesses to use the scrubbed default or a purpose-built environment', () => {
  const offenders = productionSources().flatMap(({ key, source }) => {
    if (!/\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/.test(source)) return [];
    return rawChildEnvs(source)
      .filter(({ expression }) => !RAW_ENV_EXCEPTIONS.has(`${key}: ${expression}`))
      .map(({ line, expression }) => `${key}:${line} ${expression}`);
  });
  expect(offenders, 'Remove ambient server secrets before supplying a child environment').toEqual([]);
});
