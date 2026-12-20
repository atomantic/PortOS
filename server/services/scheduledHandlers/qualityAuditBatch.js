import { qualityAuditBatchSchema } from '../../lib/cos/cosTaskMetadata.js';
import { QUALITY_BATCH_SELECTIONS, selectQualityCategories } from '../../lib/auditDomains.js';

async function plan(params, job) {
  const settings = qualityAuditBatchSchema.parse(params?.qualityAuditBatch ?? {});
  if (!job?.providerId || !job.model) return { batches: [], reason: 'Choose a provider and model on the Quality audit batch task' };
  const [{ getActiveApps }, { enrichAppsWithQuality }, { inapplicableAuditReasons }, { listMaintenanceRuns }] = await Promise.all([
    import('../apps.js'), import('../appQuality.js'), import('../appQualitySchedule.js'), import('../maintenanceRun.js'),
  ]);
  const apps = (await getActiveApps()).filter(app => app.repoPath && (settings.appId === 'all' || app.id === settings.appId));
  const active = new Set((await listMaintenanceRuns()).filter(run => run.status === 'running').map(run => run.appId));
  const eligible = apps.filter(app => !active.has(app.id));
  const enriched = await enrichAppsWithQuality(eligible, { resolveApplicability: inapplicableAuditReasons });
  const batches = enriched.flatMap(app => {
    if (app.quality?.unavailable) return [];
    const taskTypes = selectQualityCategories(app.quality, settings.selection).map(category => category.id);
    return taskTypes.length ? [{ appId: app.id, taskTypes }] : [];
  });
  const reason = !apps.length ? 'No matching active repository'
    : !eligible.length ? 'A quality batch is already running for each selected repository'
    : enriched.some(app => app.quality?.unavailable) ? 'Quality evidence unavailable for one or more repositories'
    : 'No quality checks match the selection';
  return { settings, batches, reason };
}

export async function countPending({ params, job, family } = {}) {
  if (family) return { count: 0, detail: 'Configure quality batches on their schedule card' };
  const { batches, reason } = await plan(params, job);
  return { count: batches.length, detail: batches.length ? 'Quality batches ready' : reason };
}

export async function run({ params, job, family } = {}) {
  if (family) return { dispatched: false, reason: 'Configure quality batches on their schedule card' };
  const { batches, settings, reason } = await plan(params, job);
  if (!batches.length) return { dispatched: false, reason };
  const { startMaintenanceRun } = await import('../maintenanceRun.js');
  const results = await Promise.allSettled(batches.map(batch => startMaintenanceRun({
    ...batch, ...job, mode: settings.mode, auditDepth: settings.auditDepth,
    prCompletion: settings.mode === 'fix' ? settings.prCompletion : null,
    claimBetweenAudits: false, explicitCheck: !QUALITY_BATCH_SELECTIONS.includes(settings.selection),
    exclusive: true,
  })));
  const started = results.filter(result => result.status === 'fulfilled');
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
  return {
    dispatched: started.length > 0,
    summary: `Started ${started.length} quality ${started.length === 1 ? 'batch' : 'batches'}${failures.length ? `; ${failures.length} could not start: ${failures.join(', ')}` : ''}`,
  };
}
