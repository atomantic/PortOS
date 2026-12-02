/** Queue authorized continuity audits after the originating render is durably published. */

import { createHash } from 'node:crypto';
import { mediaJobEvents } from '../mediaJobQueue/state.js';
import { enqueueJob, getJob } from '../mediaJobQueue/index.js';
import { getContinuityReport, saveContinuityReport } from './reports.js';

const auditJobId = (id) => {
  const bytes = createHash('sha256').update(`continuity-audit:${id}`).digest();
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

async function queueAudit({ id, kind, params, result }) {
  if (kind !== 'video' || !params?.continuityAudit) return;
  const jobId = auditJobId(id);
  if (getJob(jobId) || await getContinuityReport({ jobId })) return;
  const assetId = result?.generationId || id;
  const continuityAudit = { ...params.continuityAudit, assetId };
  try {
    await enqueueJob({ kind: 'continuity-audit', params: { continuityAudit } }, { jobId });
  } catch (error) {
    if (getJob(jobId)) return;
    await saveContinuityReport(continuityAudit.shot, {
      jobId, assetId, status: 'warn', auditedAt: new Date().toISOString(),
      frames: [], error: 'The continuity audit could not enter the media queue',
    });
    console.log(`⚠️ Continuity audit admission refused: ${error.code || error.name}`);
  }
}

function onCompleted(job) {
  void queueAudit(job).catch(error => console.error(`❌ Continuity audit scheduling failed: ${error.code || error.name}`));
}

export function initContinuityCompletionHook() {
  if (!mediaJobEvents.listeners('completed').includes(onCompleted)) mediaJobEvents.on('completed', onCompleted);
}
