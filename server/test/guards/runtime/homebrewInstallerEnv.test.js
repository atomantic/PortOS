import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { collectServerSources, readServerSource, SERVER_DIR } from '../../guardSources.js';

const MUTATIONS = /^(?:install|upgrade|reinstall|link|uninstall)$/;
const BREW_EXECUTABLE = /(?:^|[/\\])brew(?:\.exe)?$/;
const SHELL_MUTATION = /^(?:\S*[/\\])?brew\s+(?:install|upgrade|reinstall|link|uninstall)(?:\s|$)/;
const SPAWN_OPTIONS_INDEX = new Map([
  ['runStreamingCommand', 3],
  ['stream', 3], // Injected streaming runner in homebrewUpgrades.
  ['spawn', 2],
  ['spawnSync', 2],
  ['execFile', 2],
  ['execFileSync', 2],
  ['execFileAsync', 2],
  ['bufferedSpawn', 2],
  ['bufferedSpawnOrThrow', 2],
  ['exec', 1],
  ['execSync', 1],
]);

const name = (node) => node?.name ?? node?.property?.name;
const property = (object, key) => object?.properties?.findLast((entry) => name(entry.key) === key)?.value;

function missingInstallerEnvs(file, source) {
  const calls = [];
  const bindings = new Map();
  walkBabelAst(parseGuardSource(source), (node) => {
    if (node.type === 'CallExpression') calls.push(node);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') bindings.set(node.id.name, node.init);
  });

  function builtByInstallerEnv(value, visited = new Set()) {
    if (!value || visited.has(value)) return false;
    visited.add(value);
    if (value.type === 'Identifier') return builtByInstallerEnv(bindings.get(value.name), visited);
    if (value.type === 'ObjectExpression') {
      return value.properties.some((entry) => entry.type === 'SpreadElement' && builtByInstallerEnv(entry.argument, visited));
    }
    if (value.type !== 'CallExpression') return false;
    if (name(value.callee) === 'softwareInstallerEnv') return true;
    const builder = bindings.get(name(value.callee));
    return builder?.type === 'ArrowFunctionExpression' && builtByInstallerEnv(builder.body, visited);
  }

  return calls.flatMap((call) => {
    const callee = name(call.callee);
    const [command, args] = call.arguments;
    const executable = command?.value ?? bindings.get(name(command))?.value;
    const resolvedArgs = bindings.get(name(args)) ?? args;
    const firstArg = resolvedArgs?.elements?.[0]?.value;
    const isBrew = BREW_EXECUTABLE.test(executable ?? '') || /^(?:brew|brewBin)$/.test(name(command) ?? '');
    const directMutation = (isBrew && MUTATIONS.test(firstArg ?? ''))
      || (['exec', 'execSync'].includes(callee) && SHELL_MUTATION.test(executable ?? ''));

    // In these paths the package descriptor or wrapper supplies the argv and
    // executable. Check the environment at the actual spawn or wrapper handoff.
    const streaming = callee === 'runStreamingCommand';
    const planMutation = file === 'services/llamaServerInstall.js' && streaming
      && name(command) === 'manager' && /^(?:install|upgrade)Args$/.test(name(args) ?? '');
    const ytdlpUpgrade = file === 'services/ytdlpUpdate.js' && streaming
      && name(command) === 'command' && name(args) === 'args';
    const homebrewRunner = file === 'services/homebrewUpgrades.js' && callee === 'stream' && name(command) === 'cmd';
    const backendRunner = file === 'services/localLlmBackendInstall.js' && streaming && name(command) === 'cmd';
    const tailcatHandoff = file === 'services/tailcatRuntime.js' && callee === 'runInstall' && isBrew;

    if (!(directMutation || planMutation || ytdlpUpgrade || homebrewRunner || backendRunner || tailcatHandoff)) return [];
    const index = SPAWN_OPTIONS_INDEX.get(callee);
    // The wrappers below project their own env inside the spawn runner.
    if (index === undefined && !tailcatHandoff) return [];
    const env = tailcatHandoff ? call.arguments[2] : property(call.arguments[index], 'env');
    const line = source.slice(0, call.start).split('\n').length;
    return builtByInstallerEnv(env) ? [] : [`${file}:${line}`];
  });
}

it('uses softwareInstallerEnv for mutating Homebrew commands under services', () => {
  const offenders = collectServerSources(join(SERVER_DIR, 'services')).flatMap((file) => {
    const source = readServerSource(file);
    if (!/\bbrew\b|brewBin/.test(source)) return [];
    return missingInstallerEnvs(file, source);
  });
  expect(offenders, 'Build the mutating Homebrew child environment with softwareInstallerEnv').toEqual([]);
});

it('rejects new mutating brew spawns with missing or unrelated env', () => {
  const source = [
    "spawn('brew', ['install', 'example']);",
    "bufferedSpawn('/opt/homebrew/bin/brew', ['link', 'example'], { env: process.env });",
    "const brew = '/usr/local/bin/brew';",
    "const args = ['uninstall', 'example'];",
    "execFile(brew, args, { env: softwareInstallerEnv() });",
    "spawn('brew', ['info', 'example']);",
  ].join('\n');
  expect(missingInstallerEnvs('services/example.js', source)).toEqual(['services/example.js:1', 'services/example.js:2']);
});
