/**
 * Creative Commission surfacing (#2657): tell the user when a standing commission is blocked, or has made
 * a series. BEST-EFFORT and MUST NOT throw: callers run outside the Express request lifecycle or inside a project
 * write. Other finished work needs nothing here; finishedRun.js puts it in the Ideas feed.
 *
 * Notification-only, not the brain inbox: commissions are machine-local (see store.js) and the
 * `notifications` store never federates, whereas the inbox does, so a reminder there would put a
 * `needs_review` item for a nonexistent commission on every peer. Inbox surfacing rejoins once commissions
 * federate (#2686).
 *
 * The notifications module is lazy-imported so this stays a light leaf a mocked suite can stub.
 */

// `once` names a metadata field: a notice with the same value there is not sent again.
async function notify(commissionId, { title, description, metadata, once, link = `/creative-commission/${encodeURIComponent(commissionId)}` }) {
  try {
    const notifications = await import('../notifications.js');
    const notification = {
      type: notifications.NOTIFICATION_TYPES.CREATIVE_COMMISSION,
      title,
      description,
      priority: notifications.PRIORITY_LEVELS.MEDIUM,
      link,
      metadata: { commissionId, ...metadata },
    };
    await (once ? notifications.addNotificationOnce(once, metadata[once], notification) : notifications.addNotification(notification));
  } catch (err) {
    console.error(`❌ Commission notification surface failed (${commissionId}): ${err?.message || err}`);
  }
}

/**
 * Surface the first scheduled run of a streak that was skipped, or that failed before it made anything.
 * @param {object} commission sanitized commission record
 * @param {object} run the run entry just recorded
 */
export async function surfaceCommissionBlocked(commission, run) {
  if (!commission?.id || !run) return;
  await notify(commission.id, {
    title: `“${commission.name || 'Commission'}” ${run.status === 'failed' ? 'failed' : 'was skipped'}`,
    description: run.reason || run.error || 'No reason was recorded.',
    link: `/creative-commission/${encodeURIComponent(commission.id)}?run=${encodeURIComponent(run.id)}`,
    metadata: { runId: run.id },
  });
}

/**
 * Surface a sketch set of which every idea failed. Called after each failure, so it sends one notice per run.
 * @param {object} sketch creative sketch row of the set
 */
export async function surfaceCommissionSetFailed(sketch) {
  if (sketch?.source !== 'commission' || !sketch.run_id) return;
  const { source_id: commissionId, run_id: runId } = sketch;
  const ideas = await import('../creativeSketches/store.js')
    .then(({ listRunSketchStates }) => listRunSketchStates(runId))
    .catch((err) => {
      console.error(`❌ Commission notification surface failed (${commissionId}): ${err.message}`);
      return [];
    });
  const name = ideas[0]?.commissionName;
  if (!name || ideas.some((idea) => idea.status !== 'failed')) return;
  await notify(commissionId, {
    title: `“${name}” made nothing`,
    description: ideas.find((idea) => idea.failureReason)?.failureReason || 'Open the commission to see the run.',
    link: `/creative-commission/${encodeURIComponent(commissionId)}?run=${encodeURIComponent(runId)}`,
    metadata: { runId, failedSetRunId: runId },
    once: 'failedSetRunId',
  });
}

/**
 * Surface a commission's project that failed, or paused for a reason other than a user stop.
 * @param {object} project Creative Director project carrying `commissionId`
 */
export async function surfaceCommissionProjectBlocked(project) {
  if (!project?.commissionId) return;
  await notify(project.commissionId, {
    title: `“${project.name || 'Commission run'}” ${project.status === 'failed' ? 'failed' : 'paused'}`,
    description: project.failureReason || 'Open the commission to see the run.',
    metadata: { projectId: project.id },
  });
}

/**
 * Surface the series a finished project made. A run that only continued one names it by `seriesId`.
 * @param {object} project complete Creative Director project carrying `commissionId`
 */
export async function surfaceCommissionSeriesFinished(project) {
  const done = (project.plan?.steps ?? []).filter((step) => step.status === 'done');
  const created = done.find((step) => step.toolName === 'pipeline_createSeries' && step.result?.id)?.result;
  const seriesId = created?.id ?? done.findLast((step) => step.result?.seriesId)?.result.seriesId;
  await notify(project.commissionId, {
    title: `“${project.name || 'Commission run'}” finished`,
    description: created?.name ? `It made the series “${created.name}”.` : seriesId ? 'Open its series to read it.' : 'It made no series. Open the commission to see the run.',
    ...(seriesId ? { link: `/pipeline/series/${encodeURIComponent(seriesId)}` } : {}),
    metadata: { projectId: project.id },
  });
}

/**
 * Surface a run-history write that FAILED (#7529).
 * A cron tick has no HTTP response to carry `historyWarning`, so for the unattended case a log line would be
 * the only signal. MEDIUM priority (not LOW): nothing retries and the run row is gone, so the deep link to
 * the Creative Director project is the only route to the running work.
 *
 * Best-effort: never throws into the scheduler's fire handler. The notification names the commission (the
 * store is machine-local and never federates) but must NOT carry the directive, prompt or feedback; the
 * metadata is local ids plus the bounded classification.
 *
 * @param {object} commission sanitized commission record, or `{ id }` when the record could not be read
 * @param {object} warning the `historyWarning` persistRun produced
 */
export async function surfaceCommissionHistoryLoss(commission, warning) {
  if (!commission?.id || !warning) return;
  const name = commission.name || 'A commission';
  const link = warning.projectId
    ? `/creative-director/${encodeURIComponent(warning.projectId)}`
    : `/creative-commission/${encodeURIComponent(commission.id)}`;
  const body = warning.projectId
    ? 'The project is running, but this run was not saved to the commission’s history — it will not appear there or be ratable. Open the project to find the work.'
    : 'The outcome of this fire was not saved to the commission’s history.';

  try {
    const { addNotification, NOTIFICATION_TYPES, PRIORITY_LEVELS } = await import('../notifications.js');
    await addNotification({
      type: NOTIFICATION_TYPES.CREATIVE_COMMISSION,
      title: `“${name}” could not save its run history`,
      description: body,
      priority: PRIORITY_LEVELS.MEDIUM,
      link,
      metadata: {
        commissionId: commission.id,
        projectId: warning.projectId || null,
        historyWarning: warning.code,
        outcome: warning.outcome,
        trigger: warning.trigger,
        detail: warning.detail,
      },
    });
  } catch (err) {
    console.error(`❌ Commission history-loss surface failed (${commission.id}): ${err?.message || err}`);
  }
}
