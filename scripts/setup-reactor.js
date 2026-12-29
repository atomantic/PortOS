#!/usr/bin/env node
// Invoked automatically on the first authorized render, never at server boot.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REACTOR_SETUP_ERRORS } from './lib/reactorSetupErrors.js';
import { UV_RELEASE_ARCHIVES, UV_VERSION } from '../server/lib/uv/release.js';
import { withoutServerSecretsEnv } from '../server/lib/serverSecretEnv.js';

const root = join(import.meta.dirname, '..');
const data = process.env.PORTOS_REACTOR_DATA || join(root, 'data');
const venv = join(data, 'venvs', 'reactor');
const windows = process.platform === 'win32';
const python = join(venv, windows ? 'Scripts/python.exe' : 'bin/python');
const version = UV_VERSION;
const targets = UV_RELEASE_ARCHIVES;
const env = { ...withoutServerSecretsEnv(), UV_PYTHON_INSTALL_DIR: join(data, 'venvs', 'reactor-python'), UV_NO_PROGRESS: '1' };
function setupError(code) {
  return Object.assign(new Error(REACTOR_SETUP_ERRORS[code]), { code });
}
function run(code, executable, args, timeout = 450_000) {
  const result = spawnSync(executable, args, { env, stdio: 'ignore', shell: false, windowsHide: true, timeout, killSignal: 'SIGKILL' });
  if (result.error || result.status !== 0) throw setupError(code);
}
async function setup() {
  const target = targets[`${process.platform}-${process.arch}`];
  if (!target) throw setupError(26);
  const [triple, digest] = target;
  const directory = join(data, 'venvs', `reactor-uv-${version}`);
  const archive = join(directory, windows ? 'uv.zip' : 'uv.tar.gz');
  await mkdir(directory, { recursive: true });
  const cached = await readFile(archive).catch(() => null);
  let bytes = cached;
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) {
    const response = await fetch(`https://github.com/astral-sh/uv/releases/download/${version}/uv-${triple}.${windows ? 'zip' : 'tar.gz'}`, { signal: AbortSignal.timeout(120_000) }).catch(() => { throw setupError(20); });
    if (!response.ok) throw setupError(20);
    bytes = Buffer.from(await response.arrayBuffer().catch(() => { throw setupError(20); }));
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw setupError(21);
    await writeFile(archive, bytes);
  }
  run(22, 'tar', ['-xf', archive, '-C', directory], 30_000);
  const uv = join(directory, ...(windows ? ['uv.exe'] : [`uv-${triple}`, 'uv']));
  // An interrupted installation is repaired in place; no system Python or pip changes.
  run(23, uv, ['venv', '--python', '3.12', '--managed-python', '--allow-existing', venv]);
  // The lock is the complete closure: no install-time resolution, every file hash-checked.
  run(24, uv, ['pip', 'install', '--reinstall-package', 'reactor-sdk', '--python', python, '--only-binary', ':all:', '--require-hashes', '--no-deps', '-r', join(root, 'scripts', 'ml', 'requirements', 'requirements-reactor.lock.txt')]);
  run(25, python, ['-c', 'from reactor_sdk import Reactor; Reactor("reactor/fast-h3")'], 15_000);
  console.log('✅ Reactor runtime ready');
}
setup().catch((error) => {
  const code = Number.isInteger(error.code) && Object.hasOwn(REACTOR_SETUP_ERRORS, error.code) ? error.code : 1;
  console.error(`❌ setup reactor: ${REACTOR_SETUP_ERRORS[code] || 'Reactor runtime preparation failed; check network access and disk space, then retry the render'}`);
  process.exitCode = code;
});
