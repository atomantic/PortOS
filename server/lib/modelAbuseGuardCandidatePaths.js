/**
 * Where the shadow guard candidate's private virtualenv, pinned weights and install marker live under `data/python/`.
 *
 * Machine-local and never federated. `data/python/` is excluded from backups as a whole, so a restore
 * leaves the candidate absent until an operator installs it again. One definition, shared by the
 * acting guard (which only asks whether the marker exists) and the candidate service.
 */

import { platform } from 'node:os';
import { join } from 'node:path';
import { PATHS } from './fileUtils.js';

/** The one directory every candidate artifact lives under; removing it removes the candidate. */
export const guardCandidateDir = () => join(PATHS.data, 'python', 'prompt-guard-candidate');

export const guardCandidateVenvDir = () => join(guardCandidateDir(), 'venv');

export const guardCandidatePython = () => (platform() === 'win32'
  ? join(guardCandidateVenvDir(), 'Scripts', 'python.exe')
  : join(guardCandidateVenvDir(), 'bin', 'python3'));

export const guardCandidateModelDir = () => join(guardCandidateDir(), 'model');

/** Written last by a verified install and removed first by a reinstall: its presence is what "installed" means. */
export const guardCandidateMarkerPath = () => join(guardCandidateDir(), 'installed.json');
