/** Render one directed performance without changing the speaker's saved identity or approved delivery. */
import { join } from 'node:path';
import { sha256File } from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { voiceInstructions } from '../../lib/voice/performance.js';
import { getVoiceProfileRequired, profileArtifactDirectory } from './profiles.js';
import { synthesize } from './tts.js';

async function referencePath(id) {
  const profile = await getVoiceProfileRequired(id);
  const asset = profile.sourceAssets[0];
  const allowed = profile.kind === 'sample' ? profile.library && profile.sample.frames >= 48000
    : profile.approval.status === 'approved' && profile.routes.studio.enabled &&
      (asset?.performerConsentConfirmed || asset?.licensePosture === 'generated-original-voice');
  if (!allowed || !asset?.sha256) throw new ServerError('Choose an approved voice or a saved sample of at least one second.', { status: 409 });
  const path = join(profileArtifactDirectory(id), 'source', asset.filename);
  if (await sha256File(path) !== asset.sha256) throw new ServerError('The voice reference has changed. Choose another voice.', { status: 409 });
  return path;
}

export async function renderPerformance(input, signal) {
  const { text, engine, seed, referenceId } = input;
  const instructions = voiceInstructions(input);
  if (engine === 'zonos-small') {
    const { renderZonos } = await import('./zonosRuntime.js');
    const reference = referenceId ? await referencePath(referenceId) : undefined;
    const take = await renderZonos('small', { text, reference, instructions, seed, signal });
    if (referenceId) await referencePath(referenceId);
    return take;
  }
  return synthesize(text, { engine: engine === 'qwen-design' ? 'qwen3-tts' : engine, instructions, seed, rate: 1, signal });
}
