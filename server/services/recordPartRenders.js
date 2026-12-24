/**
 * Queue one image render per part of a record: the cards of a deck, the
 * components of a board game. Each surface names its render target, its refusal
 * and how a part becomes a job; the backend, the batch and the "queued" stamp
 * on each part are the same for all of them.
 */

import { IMAGE_GEN_MODE } from '../lib/generationModes.js';
import { recordRenderPin } from '../lib/renderTargets.js';

/**
 * The backend resolves through the render-target ladder: the request's mode,
 * the record's own `imageMode` / `imageModelId` pin, the target's saved
 * default, then the install's. A part renders from its text prompt alone.
 *
 * @param {object} options
 * @param {object} options.record - carries the render pin
 * @param {{ mode?: string, model?: string }} options.request
 * @param {string} options.target - RENDER_TARGET
 * @param {{ message: string, code: string }} options.refusal - a 400 when the backend cannot queue
 * @param {object[]} options.parts - what to render; each has an `id`
 * @param {(part: object) => object} options.jobParams - prompt, size and destination tag
 * @param {string} options.idKey - the stamp's id field, e.g. `cardId`
 * @param {(stamps: object[]) => Promise<unknown>} options.saveStamps - records which parts are queued; it skips a
 *   part whose job the completion hook already filed
 * @returns {Promise<{ mode: string, jobIds: string[] }>} job ids in `parts` order
 */
export async function renderRecordParts({ record, request, target, refusal, parts, jobParams, idKey, owner, noun, saveStamps }) {
  // Loaded on the first render only: the route and hook graphs that reach this
  // module never need them (server/AGENTS.md "Import scoping").
  const [{ getSettings }, { localPinModelId, queueableImageParams }, { enqueueImageBatch }] = await Promise.all([
    import('./settings.js'), import('./imageGen/queueableParams.js'), import('./mediaJobQueue/admission.js'),
  ]);
  const pin = recordRenderPin(record);
  const { mode, model, params } = await queueableImageParams(await getSettings(), {
    mode: request.mode, model: request.model, target, pin,
    fallbackMode: IMAGE_GEN_MODE.EXTERNAL, usableInstallFallback: false,
    localModelId: request.model || localPinModelId(pin),
  }, {}, { status: 400, ...refusal });
  const stamp = (jobs) => saveStamps(jobs.map(({ jobId }, index) => ({
    [idKey]: parts[index].id,
    render: { jobId, status: 'queued', queuedAt: new Date().toISOString(), mode, model, error: null },
  })));
  // A batch the queue fills part-way still stamps the parts that landed, so the
  // editor shows the renders that will arrive.
  const jobs = await enqueueImageBatch(parts.map((part) => ({ mode, ...params, ...jobParams(part) })), { owner, noun, onPartial: stamp });
  await stamp(jobs);
  return { mode, jobIds: jobs.map(({ jobId }) => jobId) };
}
