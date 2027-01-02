/**
 * What PortOS installed when it set Docker up on this machine, and how to start it.
 *
 * The record (`~/.portos/docker-install.json`) is the only proof of ownership: removal touches the packages it
 * lists and nothing else. On macOS the engine is a Colima profile named `portos`, apart from a person's own.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { cpus, homedir, tmpdir, totalmem } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { findCommandOnPath } from './processEnv.js';

export const PORTOS_COLIMA_PROFILE = 'portos';
const PACKAGE_MANAGERS = new Set(['brew', 'apt-get', 'dnf', 'pacman']);
const HOMEBREW_BINS = ['/opt/homebrew/bin', '/usr/local/bin'];
const GIB = 1024 ** 3;

export const dockerInstallRecordFile = (home = homedir()) => join(home, '.portos', 'docker-install.json');

/** `{ manager, packages, vm }`, or null when PortOS did not install Docker here. */
export function readDockerInstallRecord(home = homedir()) {
  let record;
  try {
    record = JSON.parse(readFileSync(dockerInstallRecordFile(home), 'utf8'));
  } catch {
    return null;
  }
  const packages = Array.isArray(record?.packages) ? record.packages.filter((name) => /^[a-z][a-z0-9.-]*$/.test(name)) : [];
  return PACKAGE_MANAGERS.has(record?.manager) ? { manager: record.manager, packages, vm: record.vm === true } : null;
}

/** A command in Homebrew's folders, which a server started at login may not have on PATH. */
export const inHomebrewBin = (name, exists = existsSync) => HOMEBREW_BINS.map((dir) => join(dir, name)).find((path) => exists(path)) ?? null;
export const findHomebrewCommand = (name, { env } = {}) => findCommandOnPath(name, { env }) || inHomebrewBin(name);

/** `env` with the tool's own folder on PATH: Colima starts `limactl` and `docker` from there. */
export const withToolPath = (bin, env) => ({ ...env, PATH: [dirname(bin), env.PATH].filter(Boolean).join(delimiter) });

/**
 * Arguments that start PortOS's own Colima profile. Colima shares only the folders it is given, and a contained run
 * mounts the worktree and a folder under the system temp directory. Its default of 2 GB is less than one run may use.
 */
export function portosColimaStartArgs({ home = homedir(), temp = realpathSync(tmpdir()), cores = cpus().length, memory = totalmem() } = {}) {
  return [
    'start', PORTOS_COLIMA_PROFILE,
    '--cpus', String(Math.max(2, Math.floor(cores / 2))),
    '--memory', String(Math.min(8, Math.max(2, Math.floor(memory / GIB / 2)))),
    '--mount', `${home}:w`, '--mount', `${temp}:w`,
    '--ssh-config=false',
  ];
}
