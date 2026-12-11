/** Shared Mind draft entry point and dispatch policy. No provider or billing
 * fallback. Only trusted service calls stamp the existing Research marker. */
import { ServerError } from '../../lib/errorHandler.js';
import { mindMediaAdapter, normalizeMindMediaPolicy } from '../../lib/persistent/mindMediaPolicy.js';
import { FAL_DEFAULT_TEXT_VIDEO_MODEL } from '../../lib/falVideoModels.js';
import { FAL_IMAGE_DEFAULT_MODEL } from '../../lib/falImageModels.js';

const deny = (message) => new ServerError(message, { status: 403, code: 'MIND_MEDIA_HELD' });

export function evaluateMindMediaDraft(rawPolicy, { kind, backend, standalone = false }, quotaDecision) {
  const policy = normalizeMindMediaPolicy(rawPolicy);
  if (standalone && !policy.standalone) return 'Standalone Mind drafts are off.';
  const adapter = mindMediaAdapter(kind, backend);
  if (!adapter) return 'This provider is not qualified for unattended Mind drafts.';
  const rule = policy[kind]?.[backend];
  if (rule === 'allow') return null;
  if (rule === 'quota' && adapter.quota && quotaDecision?.decision === 'matches') return null;
  if (rule === 'quota') return 'This provider has no verified allowance that matches the rule.';
  return 'This provider is off for Mind drafts.';
}

async function assertAllowed(input) {
  const { getConfig } = await import('../cos/cosState.js');
  const config = await getConfig();
  const reason = evaluateMindMediaDraft(config?.persistentMindWakeSignals?.mediaPolicy, input);
  if (reason) throw deny(reason);
}

export async function assertMindMediaDispatch(job, params) {
  if (params.mindResearch !== true) return;
  if (params.remoteMedia || params.mediaProviderPeerId) throw deny('Mind drafts cannot route through a peer.');
  const backend = job.kind === 'video' && params.mode === 'text' ? 'local' : params.mode;
  const { mindMediaOrigin } = params;
  if (mindMediaOrigin?.accountId) {
    const { getSavedWatch } = await import('../xSaved.js');
    const watch = await getSavedWatch(mindMediaOrigin.accountId);
    if (watch.triage !== 'mind' || !watch.allowMindRenders || (backend !== 'local' && !watch.allowMindHostedRenders)) {
      throw deny('The X account no longer allows this draft.');
    }
  } else if (backend !== 'local' && !mindMediaOrigin?.standalone) {
    throw deny('The approved hosted draft source is missing.');
  }
  await assertAllowed({ kind: job.kind, backend, standalone: mindMediaOrigin?.standalone === true });
}

export async function queueMindMediaDraft({ kind, backend = 'local', prompt, accountId, remoteId, standalone = false, review = false }) {
  if (backend === 'grok' || review === true) {
    if (!standalone && (!accountId || !remoteId)) throw deny('The proposal has no approved source.');
    if (standalone) {
      const { getConfig } = await import('../cos/cosState.js');
      const policy = normalizeMindMediaPolicy((await getConfig())?.persistentMindWakeSignals?.mediaPolicy);
      if (!policy.standalone) throw deny('Standalone Mind drafts are off.');
    }
    const { proposeMindRender } = await import('./mindRenderProposals.js');
    return proposeMindRender({ kind, backend, prompt, accountId, remoteId });
  }
  await assertAllowed({ kind, backend, standalone });
  const options = { mindResearch: true, ...(standalone || accountId ? { mindMediaOrigin: standalone ? { standalone: true } : { accountId } } : {}) };
  let queued;
  if (kind === 'image') {
    const [{ executeImageGenerate }, { generateSchema }] = await Promise.all([
      import('../imageGen/submitJob.js'), import('../../lib/imageGenValidation.js'),
    ]);
    const data = generateSchema.parse({ mode: backend, prompt, width: 768, height: 768,
      ...(backend === 'fal' ? { cloudModel: FAL_IMAGE_DEFAULT_MODEL } : {}) });
    queued = (await executeImageGenerate(data, {}, options)).body;
  } else {
    const [{ submitVideoGenJob }, { generateBodySchema }] = await Promise.all([
      import('../videoGen/submitJob.js'), import('../../lib/videoGenValidation.js'),
    ]);
    const data = generateBodySchema.parse({ backend, mode: 'text', prompt, width: 768, height: 512,
      ...(backend === 'fal' ? { falModelId: FAL_DEFAULT_TEXT_VIDEO_MODEL, falDuration: 6 } : { fps: 24, numFrames: 97 }) });
    queued = await submitVideoGenJob(data, {}, options);
  }
  if (!queued?.jobId) throw new ServerError('Media Gen did not return a queue receipt', { status: 502, code: 'MIND_MEDIA_NOT_QUEUED' });
  return { status: 'queued', mediaJobId: queued.jobId, kind, backend, link: '/media/history' };
}
