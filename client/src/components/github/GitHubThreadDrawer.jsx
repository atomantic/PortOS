import { Link, useNavigate } from '../../lib/router/index.js';
import { ExternalLink } from '../icons';
import Drawer from '../Drawer';
import Pill from '../ui/Pill';
import { formatDateTime } from '../../lib/formatters';
import { getGitHubNotification } from '../../services/apiGithub.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { AGENT_REFUSED_LABELS, AI_SKIP_LABELS, DECISION_VIEW, handoffTargetLabel, HANDOFF_SKIP_LABELS, LANE_VIEW, notificationAudienceLabel, RULE_LABELS, SIGNAL_LABELS, TRUST_VIEW } from './githubTriageLabels';

const THREAD_EVENTS = ['github:notifications:changed'];

const EVENT_LABELS = {
  triaged: 'Triaged',
  read: 'Marked read',
  done: 'Done',
  reopen: 'Back to inbox',
  mute: 'Muted',
  unsubscribe: 'Unsubscribed',
  resubscribe: 'Resubscribed',
  'handed-off': 'Handed off',
  merged: 'Merged the pull request',
  'agent-failed': 'Agent run failed',
  'deployment-approved': 'Approved the deployment',
  'deployment-rejected': 'Rejected the deployment',
};

// Kinds Autopilot writes on its own. Everything else automated is Assist's sorting.
const AUTOPILOT_KINDS = new Set(['handed-off', 'merged', 'agent-failed']);

function describeEvent(event) {
  const label = EVENT_LABELS[event.kind] || event.kind;
  if (event.kind === 'handed-off') {
    const target = handoffTargetLabel(event.detail);
    return target ? `${label} to ${target}` : label;
  }
  if (event.kind !== 'triaged') return label;
  const decision = DECISION_VIEW[event.detail?.decision]?.label || 'Needs you';
  return `${label}: ${decision}${event.detail?.mode ? ` (${event.detail.mode})` : ''}`;
}

const eventActorSuffix = (event) => {
  if (event.actor !== 'automation') return ' by you';
  if (event.kind === 'triaged') return '';
  return AUTOPILOT_KINDS.has(event.kind) ? ' by Autopilot' : ' by Assist';
};

function HandoffLine({ handoff }) {
  const lane = LANE_VIEW[handoff.lane];
  if (handoff.skipped) {
    return (
      <p className="text-xs text-gray-400">
        Autopilot left it with you: {HANDOFF_SKIP_LABELS[handoff.skipped] || AGENT_REFUSED_LABELS[handoff.skipped] || handoff.skipped}{handoff.error ? ` (${handoff.error})` : ''}
      </p>
    );
  }
  return (
    <p className="text-xs text-gray-300">
      {handoff.duplicate ? 'Already with ' : 'Handed to '}{lane?.label || handoff.lane}
      {handoff.appId && lane?.tab && (
        <> for <Link to={`/apps/${encodeURIComponent(handoff.appId)}/${lane.tab}`} className="text-port-accent">{handoff.appName || handoff.appId}</Link></>
      )}
      {!handoff.appId && handoff.taskId && (
        <> (<Link to="/cos/tasks" className="text-port-accent">Chief of Staff task</Link>)</>
      )}
      {handoff.batchSize > 1 && `, in one run with ${handoff.batchSize - 1} other notification${handoff.batchSize === 2 ? '' : 's'}`}
    </p>
  );
}

/** One thread's triage evidence and action log, opened from the Inbox at /devtools/github/inbox/:accountId/:threadId. */
export default function GitHubThreadDrawer({ accountId, threadId }) {
  const navigate = useNavigate();
  const { data: detail, error } = useSocketResource(
    () => getGitHubNotification(accountId, threadId, { silent: true }),
    {
      events: THREAD_EVENTS,
      resourceKey: JSON.stringify([accountId, threadId]),
      matchesEvent: event => event?.accountId === accountId,
    }
  );

  const close = () => navigate('/devtools/github/inbox');
  const current = detail && detail.accountId === accountId && detail.threadId === threadId ? detail : null;
  const decision = DECISION_VIEW[current?.decision];
  const trust = TRUST_VIEW[current?.trust];
  const audienceLabel = current && notificationAudienceLabel(current);
  const evidence = current?.evidence || {};

  return (
    <Drawer open onClose={close} title={current?.title || 'Notification'} subtitle={current?.repoFullName}>
      {error && !current && <p role="alert" className="text-sm text-port-error">{error.message}</p>}
      {!error && !current && <p role="status" className="text-sm text-port-text-muted">Loading…</p>}
      {current && (
        <div className="space-y-4 text-sm">
          <section className="space-y-2">
            <p className="break-words text-white">{current.title}</p>
            <div className="flex flex-wrap gap-2">
              {decision ? <Pill tone={decision.tone}>{decision.label}</Pill> : <Pill tone="muted">{current.decision ? 'Needs you' : 'Not triaged yet'}</Pill>}
              {trust && <Pill tone={trust.tone}>{trust.label}</Pill>}
              {audienceLabel && <Pill tone="muted">{audienceLabel}</Pill>}
              {current.mutedInPortOS && <Pill tone="muted">Muted in PortOS</Pill>}
              {current.yourRepo && <Pill tone="accent">Your repo</Pill>}
            </div>
            {current.htmlUrl && (
              <a href={current.htmlUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-port-accent">
                <ExternalLink size={12} aria-hidden="true" /> Open on GitHub
              </a>
            )}
          </section>

          {current.decision && (
            <section className="space-y-1">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Why</h3>
              <p className="text-gray-300">{RULE_LABELS[evidence.rule] || evidence.rule}</p>
              {evidence.actor && <p className="text-xs text-gray-400">Actor <span className="font-mono">@{evidence.actor}</span></p>}
              {evidence.commenter && <p className="text-xs text-gray-400">Latest comment by <span className="font-mono">@{evidence.commenter}</span></p>}
              {evidence.subjectState && <p className="text-xs text-gray-400">Thread is {evidence.subjectState}</p>}
              {evidence.foldedInto && <p className="text-xs text-gray-400">Same failure as a newer notice</p>}
              {evidence.handoff && <HandoffLine handoff={evidence.handoff} />}
              {evidence.ai?.skipped && <p className="text-xs text-gray-400">Assist did not sort it: {AI_SKIP_LABELS[evidence.ai.skipped] || 'screening or the provider failed'}</p>}
              {evidence.ai?.engine && <p className="text-xs text-gray-400">Sorted by a local decision classifier, not the chat model</p>}
              {evidence.metadataMissing && <p className="text-xs text-port-warning">GitHub did not return the thread's details; decided from the notification alone.</p>}
              {current.signals.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-5 text-xs text-port-error">
                  {current.signals.map((signal) => <li key={signal}>{SIGNAL_LABELS[signal] || signal}</li>)}
                </ul>
              )}
            </section>
          )}

          <section className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">History</h3>
            {current.events.length === 0 ? (
              <p className="text-xs text-gray-500">Nothing yet.</p>
            ) : (
              <ul className="space-y-1">
                {current.events.map((event, index) => (
                  <li key={`${event.at}-${index}`} className="flex flex-wrap justify-between gap-x-3 text-xs">
                    <span className="text-gray-300">{describeEvent(event)}{eventActorSuffix(event)}</span>
                    <span className="text-gray-500">{formatDateTime(event.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
