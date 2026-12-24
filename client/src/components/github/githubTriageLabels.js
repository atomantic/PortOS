import { PULL_REQUEST_ACTION_LABELS, PULL_REQUEST_ATTEMPT_CODES as CODE, PULL_REQUEST_RULE_KINDS } from '../../../../server/lib/github/pullRequestActions.js';

// Display labels for the GitHub inbox's triage (server/lib/githubNotificationTriage.js).
// `needs-you` has no chip: it is the inbox's default state.
export const DECISION_VIEW = {
  suspect: { tone: 'error', label: 'Suspect' },
  'surface-high': { tone: 'error', label: 'High priority' },
  surface: { tone: 'accent', label: 'Worth a look' },
  'suggest-review': { tone: 'accent', label: 'Suggest Do:Review' },
  'suggest-untrusted-review': { tone: 'warning', label: 'Suggest Untrusted:Review' },
  'suggest-mark-read': { tone: 'muted', label: 'Closed or merged' },
  'handled-by-pr-workflow': { tone: 'success', label: 'PR workflow has it' },
  duplicate: { tone: 'muted', label: 'Duplicate' },
  'suggest-done': { tone: 'muted', label: 'Suggest done' },
  'suggest-mute': { tone: 'muted', label: 'Suggest mute' },
  'handed-off': { tone: 'success', label: 'Handed off' },
};

// Suggestions that are also an action: the chip is a button that does it.
// `agent` opens Resolve with agent's picker (the thread's own lane decides
// Do:Review or Untrusted:Review); the rest apply that inbox action.
export const DECISION_ACTIONS = {
  'suggest-review': { action: 'agent', label: 'Do:Review' },
  'suggest-untrusted-review': { action: 'agent', label: 'Untrusted:Review' },
  'suggest-done': { action: 'done', label: 'Mark done' },
  'suggest-mark-read': { action: 'done', label: 'Mark done' },
  duplicate: { action: 'done', label: 'Mark done' },
  'suggest-mute': { action: 'mute', label: 'Mute' },
};

export const TRUST_VIEW = {
  yours: { tone: 'success', label: 'You' },
  trusted: { tone: 'success', label: 'Trusted' },
  outside: { tone: 'warning', label: 'Outside' },
};

// Why a thread got its decision, one line per rule.
export const RULE_LABELS = {
  'spam-signal': 'A spam check matched, so nothing will act on it automatically',
  'security-alert': 'Security alerts always surface first',
  'deployment-approval': 'A deployment is waiting for your approval',
  'invitation-never-accepted': 'Invitations surface and are never accepted automatically',
  'finished-thread': 'The issue or pull request is already closed or merged',
  'ci-default-branch': 'CI failed on the default branch',
  'ci-watched-by-pr-workflow': 'CI on a branch of a PortOS managed app, which its PR workflow handles',
  'own-pr-in-managed-repo': 'Activity on your own PR in a PortOS managed app, which its PR workflow handles',
  'ci-other': 'CI result outside the default branch of a repo PortOS does not manage',
  'review-trusted-author': 'Review requested by you or a collaborator with write access',
  'review-outside-author': 'Review requested on your repo by someone without write access',
  'review-elsewhere': 'Review requested on a repo you do not own',
  'mention-elsewhere': 'Mentioned in a repo you do not own',
  default: 'No rule applied, so it waits for you',
  learned: 'You handled threads like this the same way before',
  'ai-surface': 'Assist read it and thinks you should see it',
  'ai-done': 'Assist read it and found nothing for you to do',
  'ai-suggest-mute': 'Assist read it and thinks the thread is noise',
};

// Why Assist did not sort a thread, by the code the screening path returns.
export const AI_SKIP_LABELS = {
  'github-notification-provider-not-allowed': 'No AI provider this account allows is available',
  'untrusted-content-blocked': 'The abuse guard flagged its text',
  'untrusted-content-too-large': 'Its text is over the screening limit',
  'untrusted-content-jev-abstained': 'The local classifier could not tell, and this source is set to never ask a chat model',
};

export const ACTION_LABELS = {
  done: 'Marked done',
  read: 'Marked read',
  mute: 'Muted',
  'handed-off': 'Handed off',
  merged: 'Merged',
  'agent-failed': 'Agent run failed',
};

// The lanes Autopilot hands threads to, and the app tab each one reports on.
export const LANE_VIEW = {
  'pr-reviewer': { label: 'Untrusted:Review', tab: 'pull-requests' },
  'dependency-updates': { label: 'dependency updates', tab: 'tasks' },
  // A one-off CoS task in a scratch clone, for a repo no app manages.
  'security-fix': { label: 'a security fix agent', tab: null },
  'do-review': { label: 'a Do:Review agent', tab: 'pull-requests' },
  // A one-off CoS task in a scratch clone for any other vouched thread (#13191).
  'notification-resolve': { label: 'a CoS agent', tab: null },
};

// Where a hand-off went. A lane names it; a pull-request action (evidence written by
// githubNotificationPullRequest.js carries `action`, not `lane`) names it by its button label.
export const handoffTargetLabel = (detail) => LANE_VIEW[detail?.lane]?.label || detail?.lane
  || PULL_REQUEST_ACTION_LABELS[detail?.action] || null;

// The notification kinds an automation rule can name (GITHUB_AGENT_RULE_KINDS on the server).
export const AGENT_RULE_KINDS = [
  { value: 'review-request', label: 'Review requests', hint: 'A review request starts a review-only Do:Review run that publishes an inline review. An outside pull request in one of your apps goes to Untrusted:Review instead.' },
  { value: 'security-alert', label: 'Security alerts', hint: 'A security alert starts a run that updates the vulnerable dependencies, opens a pull request and merges it when checks pass. A rule never marks one done or mutes it.' },
  { value: 'issue-activity', label: 'Issue activity', hint: 'Activity on an issue, mentions included, stays in the inbox. Claim the issue from its app’s Issues tab to start work.' },
  { value: 'ci-activity', label: 'CI activity', hint: 'A workflow run or check suite notice. By default Autopilot and Assist mark these done. An agent looks into a failure only in a repo of yours.' },
  { value: 'own-pr', label: 'Your pull requests', hint: 'Activity on a pull request you opened. An agent takes it only when everyone in the thread is you or trusted.' },
  { value: 'dependabot-pr', label: 'Dependabot pull requests', hint: 'Verified Dependabot pull requests. Merge when checks pass rechecks the current head, CI and review requirements every scheduled run, then merges directly without an AI call.' },
  { value: 'pull-request', label: 'Other pull requests', hint: 'Subscribed pull-request activity. Run Do:Review or the screened Untrusted:Review task used by your apps.' },
  { value: 'mention', label: 'Mentions', hint: 'You or your team were mentioned outside an issue; a mention on an issue follows the Issue activity rule. An agent takes it only when everyone in the thread is you or trusted.' },
  { value: 'release', label: 'Releases', hint: 'A new release in a repo you watch. Release notes are outside text, so a rule cannot start an agent.' },
  { value: 'other', label: 'Everything else', hint: 'Any notification no other kind names: discussions, commits and the like. GitHub names no trusted author for these, so a rule cannot start an agent.' },
  // By GitHub's own reason, on any issue, pull request or discussion. They only
  // mark done, mute or leave, and a matching one wins over the kinds above.
  { value: 'reason-comment', label: 'Comments on threads you follow', hint: 'GitHub reason "comment": someone commented on a thread you follow. Wins over Issue activity and Other pull requests for these threads, and never starts an agent.' },
  { value: 'reason-subscribed', label: 'Threads and repos you watch', hint: 'GitHub reasons "subscribed" and "manual": you watch the repository or subscribed to the thread. Wins over the kinds above and never starts an agent.' },
  { value: 'reason-state-change', label: 'Opened, closed or merged', hint: 'GitHub reason "state_change": a thread you follow was opened, closed or merged. Wins over the kinds above and never starts an agent.' },
  { value: 'reason-assign', label: 'Assigned to you', hint: 'GitHub reason "assign": an issue or pull request was assigned to you. Wins over the kinds above and never starts an agent.' },
  { value: 'reason-author', label: 'Activity on your own threads', hint: 'GitHub reason "author": new activity on something you opened. Wins over Your pull requests and Issue activity and never starts an agent.' },
];

// Kinds named by GitHub's notification reason (REASON_RULE_KINDS on the server).
export const REASON_RULE_KIND_VALUES = AGENT_RULE_KINDS.filter(({ value }) => value.startsWith('reason-')).map(({ value }) => value);

// What an automation rule does (GITHUB_AGENT_RULE_ACTIONS on the server).
export const RULE_ACTIONS = [
  { value: 'agent', label: 'Start a CoS agent' },
  ...Object.entries(PULL_REQUEST_ACTION_LABELS).map(([value, label]) => ({ value, label: value === 'merge' ? 'Merge when checks pass' : label })),
  { value: 'done', label: 'Mark done' },
  { value: 'mute', label: 'Mute the thread' },
  { value: 'leave', label: 'Leave in the inbox' },
];

// Kinds an `agent` rule never starts a run for: releases and uncategorised
// threads are refused as outside content (genericRefusal), and issue activity
// has no lane. A rule saved with one still loads; it is shown as never running.
export const agentNeverRuns = kind => kind === 'release' || kind === 'other' || kind === 'issue-activity';

// Security alerts are never marked done or muted by a rule.
export const actionsForKind = kind => RULE_ACTIONS.filter(({ value }) => {
  if (kind === 'security-alert') return value === 'agent' || value === 'leave';
  if (REASON_RULE_KIND_VALUES.includes(kind)) return value === 'done' || value === 'mute' || value === 'leave';
  if (value === 'merge') return kind === 'dependabot-pr';
  if (value === 'agent' && agentNeverRuns(kind)) return false;
  return !['do-review', 'untrusted-review'].includes(value) || PULL_REQUEST_RULE_KINDS.includes(kind);
});

// A rule's action; a legacy `agent` boolean reads as agent / leave.
export const ruleActionOf = (rule) => rule?.action || (rule?.agent === true ? 'agent' : 'leave');

// Why Resolve with agent is unavailable for a thread (agentHandoff on the server).
export const AGENT_REFUSED_LABELS = {
  'private-account': 'Allow agents on this Private account in Accounts to resolve it with an agent',
  'no-managed-app': 'Add this repo as a PortOS app to resolve it with an agent',
  'outside-content': 'Outside content goes only to the screened Untrusted:Review lane',
  'comment-unchecked': 'Its latest comment has not been checked yet; new activity on the thread re-checks it',
  'deployment-approval': 'Only you approve deployments: use Review deployment',
  invitation: 'Only you accept or decline invitations',
  'security-alert': 'Security alerts go only to their dependency update or security fix agents',
  finished: 'Nothing is left to do here: mark it done',
  'handed-off': 'An agent already has this thread',
  'no-repo': 'It names no repository for an agent to work in',
  suspect: 'Suspect threads never go to an agent',
};

// Why an automatic pull-request run left the PR alone, keyed by the stored code
// (PULL_REQUEST_ATTEMPT_CODES). A wait is muted; a refusal the user can change is a warning.
export const PULL_REQUEST_ATTEMPT_LABELS = {
  [CODE.NOT_READY]: { tone: 'muted', text: 'Auto-merge is waiting for passing checks and merge readiness.' },
  [CODE.NOT_DEPENDABOT]: { tone: 'warning', text: 'Auto-merge only takes verified Dependabot pull requests in your repositories.' },
  [CODE.CANNOT_MERGE]: { tone: 'warning', text: 'This account cannot merge in this repository. Change its access on GitHub.' },
  [CODE.UNTRUSTED_AUTHOR]: { tone: 'warning', text: 'Merge needs a pull request from a trusted author.' },
  [CODE.MERGE_FAILED]: { tone: 'warning', text: 'GitHub refused the merge. Check the pull request for conflicts or branch rules.' },
  [CODE.MERGE_UNCONFIRMED]: { tone: 'warning', text: 'GitHub did not confirm the merge, so the notification stays open.' },
  [CODE.NOT_OPEN]: { tone: 'warning', text: 'The pull request is closed, so the rule did not run.' },
  [CODE.REVIEW_NOT_ALLOWED]: { tone: 'warning', text: 'This account or pull request does not allow this review.' },
  [CODE.OUTSIDE_DISCUSSION]: { tone: 'warning', text: 'The review needs trusted discussion participants. Read the outside comments on GitHub first.' },
  [CODE.REVIEW_NOT_QUEUED]: { tone: 'warning', text: 'The review could not be queued.' },
  [CODE.NO_MANAGED_APP]: { tone: 'warning', text: 'Untrusted:Review needs this repo added as a PortOS app.' },
  [CODE.NO_TARGET]: { tone: 'warning', text: 'This notification does not name a pull request.' },
  [CODE.TARGET_CHANGED]: { tone: 'warning', text: 'The notification now points at a different pull request.' },
  [CODE.NOT_ACTIONABLE]: { tone: 'warning', text: 'This notification is no longer a pull request you can act on.' },
  [CODE.RULE_CHANGED]: { tone: 'warning', text: 'The automation rule changed, so it did not run on this pull request.' },
  [CODE.UNAVAILABLE]: { tone: 'warning', text: 'The current pull request could not be read from GitHub.' },
  [CODE.ACTION_REFUSED]: { tone: 'warning', text: 'The automatic action was refused. Open the pull request on GitHub to check it.' },
  [CODE.ACTION_FAILED]: { tone: 'warning', text: 'The automatic action failed. It will be tried again on a later run.' },
};

// The attempt's view for the card: an unknown or older code gets the general sentence.
export const pullRequestAttemptView = attempt => attempt && (PULL_REQUEST_ATTEMPT_LABELS[attempt.reason]
  || PULL_REQUEST_ATTEMPT_LABELS[CODE.ACTION_REFUSED]);

// Why Autopilot left a thread with you instead of handing it off.
export const HANDOFF_SKIP_LABELS = {
  'private-account': 'Agents are not allowed on this Private account (Accounts)',
  'no-managed-app': 'No PortOS app manages this repo',
  'lane-unavailable': 'The lane would not take it',
};

// A learned Mark done or Mute applies only once seen this often
// (LEARN_QUIET_AFTER on the server); Show me applies at once.
const LEARN_QUIET_AFTER = 2;
export const learnedRulePending = rule => rule.decision !== 'surface' && !(rule.hits >= LEARN_QUIET_AFTER);

export const LEARNED_DECISION_LABELS = {
  surface: 'Show me',
  'suggest-done': 'Mark done',
  'suggest-mute': 'Mute',
};

export const SIGNAL_LABELS = {
  'new-account': 'Actor account is less than 30 days old',
  'first-time-actor': 'Actor has no history in this repo',
  'mass-mention': 'The latest comment mentions many people',
  'unrelated-repo': 'First notification from a repo you have no tie to',
};

// Why you are on a thread, as a sentence plus the color that marks how it asks
// for action: red needs a fix or a decision now, amber wants a reply, blue wants
// a review, green is your own work, gray is background.
export const REASON_WHY = {
  approval_requested: { tone: 'error', text: 'A deployment is waiting for your approval' },
  assign: { tone: 'warning', text: 'Assigned to you' },
  author: { tone: 'success', text: 'You opened this and it has new activity' },
  ci_activity: { tone: 'error', text: 'A CI run or check finished' },
  comment: { tone: 'warning', text: 'Someone commented on a thread you follow' },
  invitation: { tone: 'warning', text: 'You were invited to a repository' },
  manual: { tone: 'muted', text: 'You subscribed to this thread' },
  mention: { tone: 'warning', text: 'You were mentioned' },
  review_requested: { tone: 'accent' },
  security_alert: { tone: 'error', text: 'A security alert on your dependencies' },
  state_change: { tone: 'muted', text: 'It was opened, closed or merged' },
  subscribed: { tone: 'muted', text: 'You are watching this repository' },
  team_mention: { tone: 'warning', text: 'Your team was mentioned' },
};

// The row's left accent edge per tone.
export const TONE_EDGE = {
  error: 'border-l-port-error',
  warning: 'border-l-port-warning',
  accent: 'border-l-port-accent',
  success: 'border-l-port-success',
  muted: 'border-l-port-border',
};

// GitHub's mergeable_state for an open PR, as what it means for you.
export const MERGE_STATE_VIEW = {
  clean: { tone: 'success', label: 'Ready to merge' },
  has_hooks: { tone: 'success', label: 'Ready to merge' },
  unstable: { tone: 'warning', label: 'Checks failing' },
  blocked: { tone: 'error', label: 'Blocked: needs review or checks' },
  behind: { tone: 'warning', label: 'Behind base branch' },
  dirty: { tone: 'error', label: 'Merge conflicts' },
  draft: { tone: 'muted', label: 'Draft' },
};

/**
 * The state chip for a thread's issue or pull request, or null when the forge
 * did not report one (CI, releases, invitations).
 */
export function subjectStatusChip(subjectType, status) {
  if (!status?.state) return null;
  if (status.state === 'merged') return { tone: 'accent', label: 'Merged', key: 'merged' };
  // A closed issue is resolved work (the row icon is purple); only an unmerged closed PR reads as a failure.
  if (status.state === 'closed') return { tone: subjectType === 'PullRequest' ? 'error' : 'muted', label: 'Closed', key: 'closed' };
  if (subjectType === 'PullRequest' && status.draft) return { tone: 'muted', label: 'Draft', key: 'draft' };
  if (subjectType === 'PullRequest') {
    const merge = MERGE_STATE_VIEW[status.mergeState];
    // A clean PR is only ready when nothing waits on you or on its maintainers:
    // conflicts and failing checks still show first.
    if (!merge || merge.tone === 'success') {
      if (status.awaitingReply) return { tone: 'warning', label: 'Reply needed', key: 'reply' };
      if (merge && status.canMerge === false) return { tone: 'muted', label: 'Awaiting maintainer', key: 'maintainer' };
    }
    return merge ? { ...merge, key: status.mergeState } : { tone: 'success', label: 'Open', key: 'open' };
  }
  return status.state === 'open' ? { tone: 'success', label: 'Open', key: 'open' } : null;
}

// GitHub's `reason` vocabulary, phrased for a glance.
export const REASON_LABELS = {
  approval_requested: 'Deploy approval',
  assign: 'Assigned',
  author: 'You opened',
  ci_activity: 'CI',
  comment: 'Comment',
  invitation: 'Invitation',
  manual: 'Subscribed',
  mention: 'Mention',
  review_requested: 'Review requested',
  security_alert: 'Security alert',
  state_change: 'State change',
  subscribed: 'Watching',
  team_mention: 'Team mention',
};

export function notificationAudienceLabel({ reason, audience }) {
  if (reason === 'review_requested') return {
    direct: 'Current review request: you',
    team: 'Current review request: your team',
    'direct-and-team': 'Current review request: you and your team',
  }[audience] || 'Review recipient unknown';
  return { direct: 'To you', team: 'To your team' }[audience] || null;
}
