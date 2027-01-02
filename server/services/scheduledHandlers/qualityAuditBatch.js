import { qualityAuditBatchSchema } from '../../lib/cos/cosTaskMetadata.js';
import { QUALITY_BATCH_SELECTIONS, selectQualityCategories } from '../../lib/auditDomains.js';
import { pluralize } from '../../lib/textUtils.js';

async function plan(params, job) {
  const settings = qualityAuditBatchSchema.parse(params?.qualityAuditBatch ?? {});
  if (!job?.providerId || !job.model) return { batches: [], reason: 'Choose a provider and model on the Quality audit batch task' };
  const [{ getActiveApps }, { enrichAppsWithQuality }, { readLaneIssues }, { inapplicableAuditReasons }, { listMaintenanceRuns }] = await Promise.all([
    import('../apps.js'), import('../appQuality.js'), import('../appLaneHealth.js'), import('../appQualitySchedule.js'), import('../maintenanceRun.js'),
  ]);
  const apps = (await getActiveApps()).filter(app => app.repoPath && (settings.appId === 'all' || app.id === settings.appId));
  const active = new Set((await listMaintenanceRuns()).filter(run => run.status === 'running').map(run => run.appId));
  const eligible = apps.filter(app => !active.has(app.id));
  // Only this selection uses the score. A saved tracker read can still show a finding that was closed since,
  // and that category needs no new audit, so it waits for a fresh one.
  const enriched = await enrichAppsWithQuality(eligible, { resolveApplicability: inapplicableAuditReasons,
    ...(settings.selection === 'below-composite' && { readLaneIssues: (app, options) => readLaneIssues(app, { ...options, fresh: true }) }) });
  // A failed read cannot tell a fixed category from an open one.
  const untold = app => Boolean(app.quality?.tracker?.failedAt);
  const batches = enriched.flatMap(app => {
    if (app.quality?.unavailable || untold(app)) return [];
    const taskTypes = selectQualityCategories(app.quality, settings.selection).map(category => category.id);
    return taskTypes.length ? [{ appId: app.id, taskTypes }] : [];
  });
  const unavailable = enriched.filter(app => app.quality?.unavailable).length;
  const untracked = enriched.filter(untold).length;
  const reason = !apps.length ? 'No matching active repository'
    : !eligible.length ? 'A quality batch is already running for each selected repository'
    : unavailable ? 'Quality evidence unavailable for one or more repositories'
    : untracked ? 'Could not check the tracker for one or more repositories, so their open findings are not known'
    : 'No quality checks match the selection';
  return { settings, batches, unavailable, untracked, reason };
}

export async function run({ params, job } = {}) {
  const { batches, settings, unavailable, untracked, reason } = await plan(params, job);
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
  if (!started.length) {
    // One provider refuses every repository alike. No full stop: the toast adds it.
    const reasons = [...new Set(failures)].join(', ').replace(/\.$/, '');
    return { dispatched: false, reason: `Could not start ${failures.length} quality ${failures.length === 1 ? 'batch' : 'batches'}: ${reasons}` };
  }
  return {
    dispatched: true,
    summary: `Started ${started.length} quality ${started.length === 1 ? 'batch' : 'batches'}${failures.length ? `; ${failures.length} could not start: ${failures.join(', ')}` : ''}${unavailable ? `; quality evidence unavailable for ${pluralize(unavailable, 'repository', 'repositories')}` : ''}${untracked ? `; could not check the tracker for ${pluralize(untracked, 'repository', 'repositories')}` : ''}`,
  };
}
