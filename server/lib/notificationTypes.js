/**
 * Notification vocabulary, forwarding labels, and the allowlisted `NOTIFICATION_ACTION_POLICY` used to
 * admit source-owned obligations into the Review Queue.
 */

/** Notification vocabulary and labels shared by producers and forwarding settings. */
export const NOTIFICATION_CATALOG = {
  MEMORY_APPROVAL: { key: 'memory_approval', label: 'Memory Approvals' },
  TASK_APPROVAL: { key: 'task_approval', label: 'Task Approvals' },
  REQUIRED_CI_MIGRATION: { key: 'required_ci_migration', label: 'Required CI Check Changes' },
  CODE_REVIEW: { key: 'code_review', label: 'Code Reviews' },
  HEALTH_ISSUE: { key: 'health_issue', label: 'Health Issues' },
  GOAL_CHECK_IN: { key: 'goal_check_in', label: 'Goal Check-ins' },
  BRIEFING_READY: { key: 'briefing_ready', label: 'Briefings' },
  AUTOBIOGRAPHY_PROMPT: { key: 'autobiography_prompt', label: 'Autobiography Prompts' },
  PLAN_QUESTION: { key: 'plan_question', label: 'Plan Questions' },
  AGENT_WARNING: { key: 'agent_warning', label: 'Agent Warnings' },
  AUTOPILOT_PAUSED: { key: 'autopilot_paused', label: 'Autopilot Paused' },
  DAILY_POST_REMINDER: { key: 'daily_post_reminder', label: 'POST Reminders' },
  CREATIVE_COMMISSION: { key: 'creative_commission', label: 'Creative Commissions' },
  MUSIC_VIDEO_ATTENTION: { key: 'music_video_attention', label: 'Music Video Attention' },
  ACTION_DUE: { key: 'action_due', label: 'Scheduled Actions Due' },
  SHARE_BLOCKED: { key: 'share_blocked', label: 'Blocked Shares' },
  YOUTUBE_COMMENT: { key: 'youtube_comment', label: 'YouTube Comments' },
  GITHUB_AUDIT: { key: 'github_audit', label: 'GitHub Audit Reports' },
  MIND_RENDER_PROPOSAL: { key: 'mind_render_proposal', label: 'Mind Render Proposals' },
  MIND_MOOD_BOARD_IMPORT: { key: 'mind_mood_board_import', label: 'Mind Mood Board Imports' },
  MIND_RESEARCH_READY: { key: 'mind_research_ready', label: 'Mind Research Renders' },
  MEDIA_DELETE_FAILED: { key: 'media_delete_failed', label: 'Media Delete Outcomes' }
};

export const NOTIFICATION_TYPES = Object.fromEntries(
  Object.entries(NOTIFICATION_CATALOG).map(([name, { key }]) => [name, key])
);

// These are the only notification types that can enter the canonical action
// queue. Everything else remains history/context until its owning domain adds
// an explicit source adapter and mutation contract.
export const NOTIFICATION_ACTION_POLICY = Object.freeze({
  [NOTIFICATION_TYPES.MEMORY_APPROVAL]: {
    label: 'Memory approval',
    category: 'memory-approval',
    actionSource: 'memory',
    actionKind: 'memory.approval',
    referenceFields: ['memoryId'],
    required: true,
    operations: [
      { id: 'approve', label: 'Approve', available: true },
      { id: 'reject', label: 'Reject', available: true },
    ],
  },
  [NOTIFICATION_TYPES.TASK_APPROVAL]: {
    label: 'Task approval',
    category: 'task-approval',
    actionSource: 'cos',
    actionKind: 'task.approval',
    referenceFields: ['taskId'],
    required: true,
    operations: [{ id: 'approve', label: 'Approve', available: true }],
  },
  [NOTIFICATION_TYPES.REQUIRED_CI_MIGRATION]: {
    label: 'Required CI check change',
    category: 'required-ci-migration',
    actionSource: 'ci-rules',
    actionKind: 'github.required-ci-migration',
    referenceFields: ['revision'],
    required: true,
    operations: [],
  },
  [NOTIFICATION_TYPES.CODE_REVIEW]: {
    label: 'Content review',
    category: 'content-review',
    actionSource: 'content',
    actionKind: 'content.review',
    referenceFields: ['prNumber', 'reviewId', 'referenceId'],
    required: true,
    operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
  },
  [NOTIFICATION_TYPES.PLAN_QUESTION]: {
    label: 'Plan question',
    category: 'plan-question',
    actionSource: 'plan',
    actionKind: 'plan.question',
    referenceFields: ['agentId', 'appId', 'referenceId'],
    fallbackDrillTo: '/cos',
    required: true,
    operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
  },
  [NOTIFICATION_TYPES.AUTOPILOT_PAUSED]: {
    label: 'Paused automation',
    category: 'autopilot-paused',
    actionSource: 'autopilot',
    actionKind: 'autopilot.resume',
    referenceFields: ['autopilotPauseSeriesId', 'runId'],
    compoundReference: true,
    required: true,
    operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
  },
  [NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL]: {
    label: 'Mind render proposal',
    category: 'mind-render-proposal',
    actionSource: 'media',
    actionKind: 'media.render-proposal',
    required: true,
    referenceFields: ['proposalId'],
    drillLabel: 'Review render prompt',
    operations: [{ id: 'complete', label: 'Mark reviewed', available: true }],
  },
  [NOTIFICATION_TYPES.MIND_RESEARCH_READY]: {
    label: 'Mind research render',
    category: 'mind-research-ready',
    actionSource: 'media',
    actionKind: 'media.research-ready',
    required: true,
    referenceFields: ['renderId'],
    operations: [
      { id: 'rate', label: 'Rate draft', available: true, input: { type: 'rating', required: true, options: ['positive', 'negative'] } },
      { id: 'complete', label: 'Mark reviewed without rating', available: true },
    ],
  },
  [NOTIFICATION_TYPES.MUSIC_VIDEO_ATTENTION]: {
    label: 'Music video needs attention',
    category: 'music-video-attention',
    actionSource: 'music-video',
    actionKind: 'music-video.attention',
    referenceFields: ['projectId', 'runId'],
    compoundReference: true,
    required: true,
    operations: [],
    accepts: (notification) => notification.metadata?.status !== 'completed',
  },
});

export const AVAILABLE_FORWARD_TYPES = Object.values(NOTIFICATION_CATALOG);
