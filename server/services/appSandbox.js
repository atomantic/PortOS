/**
 * Gets Docker ready for apps whose installs and tests run in the containment profile, and reports on it.
 *
 * Saving an app's sandbox setting turns the `docker-containment` feature on, installs or starts Docker and pulls the
 * image the repository needs, so nobody has to visit Settings first. The last app to leave the sandbox takes the
 * Docker that PortOS installed with it. The same preparation runs at agent launch and before each
 * contained run, because Docker can be stopped or the repository can move to another Node version in between.
 */

import { DOCKER_CONTAINMENT_FEATURE_ID, DOCKER_CONTAINMENT_SETTINGS_KEY } from '../lib/dockerContainment.js';
import { isAppSandboxed } from '../lib/apps/sandboxRules.js';
import { expandHome } from '../lib/paths.js';
import { ensureContainedImage, getDockerContainmentStatus, reconcileDockerContainment } from './dockerContainment.js';
import { ensureDockerEngine } from './dockerEngineStart.js';
import { dockerInstallActivity, ensureDockerInstalled, reconcileDockerInstall } from './dockerInstall.js';
import { resolveForgeForRepo } from './forgeAuth.js';
import { isInstanceFeatureEnabled, updateInstanceFeature } from './instanceFeatures.js';
import { getSettings } from './settings.js';

async function readContainment() {
  const [enabled, settings] = await Promise.all([isInstanceFeatureEnabled(DOCKER_CONTAINMENT_FEATURE_ID), getSettings()]);
  return { enabled, stored: settings?.instanceFeatures?.[DOCKER_CONTAINMENT_FEATURE_ID]?.enabled, settings: settings?.[DOCKER_CONTAINMENT_SETTINGS_KEY] ?? {} };
}

/**
 * Install Docker if it is missing, start it if it is stopped, and pull the repository's pinned image if it is missing.
 * @returns {Promise<{ ready: boolean, state: string, message: string, engine?: object }>} `engine` is the verdict to run on
 */
export async function prepareAppSandbox({ worktree }) {
  const { enabled, settings } = await readContainment();
  if (!enabled) return { ready: false, state: 'disabled', message: 'Docker containment is off. Turn it on in Settings > Features.' };
  let engine = await ensureDockerEngine();
  if (engine.state === 'docker-missing') {
    const installed = await ensureDockerInstalled();
    if (!installed.success) return { ready: false, state: engine.state, message: installed.error, engine };
    engine = await ensureDockerEngine();
  }
  if (!engine.ready) return { ready: false, state: engine.state, message: engine.message, engine };
  const image = await ensureContainedImage({ worktree, settings, engine });
  return { ready: image.ok, state: image.ok ? 'ready' : 'image-missing', message: image.ok ? engine.message : image.error, engine };
}

/**
 * Undo an explicit "off" for the containment feature, for a person who just chose Docker for an app. It goes back to
 * following the apps rather than to a stored "on", so it goes off again with the last app that needs it.
 */
export async function allowContainment() {
  if ((await readContainment()).stored === false) await updateInstanceFeature(DOCKER_CONTAINMENT_FEATURE_ID, null);
}

/** Apply a saved change to an app's sandbox or contribution mode. Docker gets ready in the background. */
export async function reconcileAppSandbox(app) {
  const { enabled } = await readContainment();
  const prepared = enabled && isAppSandboxed(app) && app.repoPath ? prepareAppSandbox({ worktree: expandHome(app.repoPath) }) : Promise.resolve();
  prepared.then(() => reconcileDockerContainment({ enabled, reason: 'app-sandbox' }))
    .then(() => (enabled ? null : reconcileDockerInstall({ enabled: false })))
    .catch((err) => console.error(`❌ Preparing Docker for ${app.name} failed: ${err.message}`));
}

/** What the app's Workflow tab shows beside the setting. */
export async function getAppSandboxStatus(app) {
  const [{ enabled, settings }, forge] = await Promise.all([
    readContainment(),
    app.repoPath ? resolveForgeForRepo(expandHome(app.repoPath), { forgeAccount: app.forgeAccount }).catch(() => null) : null,
  ]);
  const { state, ready, message } = await getDockerContainmentStatus({ enabled, settings });
  const owner = forge?.owner ?? null;
  return {
    sandboxed: isAppSandboxed(app),
    docker: { state, ready, message: dockerInstallActivity() ?? message, busy: dockerInstallActivity() !== null },
    // Null when the repository belongs to a signed-in account of this install.
    otherOwner: owner && owner.toLowerCase() !== forge.account?.toLowerCase() ? owner : null,
  };
}
