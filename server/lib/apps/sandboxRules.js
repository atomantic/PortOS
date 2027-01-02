/**
 * Where agents run a managed app's installs, tests and builds: in the Docker containment profile or on this machine.
 *
 * The choice is the app's own (`sandbox`), separate from its contribution workflow. With no choice saved, an app whose
 * workflow says other people write its code (a shared or an upstream repository) uses Docker, and every other app runs
 * on this machine. PortOS itself never defaults to Docker. Browser-safe: the Workflow tab shows the same default the server applies.
 */

import { PORTOS_APP_ID } from '../appIdentity.js';

export const APP_SANDBOX_MODES = Object.freeze(['docker', 'off']);

/** The mode an app gets while its own setting is unset. */
export function defaultAppSandbox(app) {
  return ['collaborator', 'upstream'].includes(app?.contributionMode) && app.id !== PORTOS_APP_ID ? 'docker' : 'off';
}

export const isAppSandboxed = (app) =>
  (APP_SANDBOX_MODES.includes(app?.sandbox) ? app.sandbox : defaultAppSandbox(app)) === 'docker';
