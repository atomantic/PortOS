import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from '../../lib/router/index.js';
import { Bot, Pencil, Play, Undo2, X } from '../icons';
import { ABUSE_GUARD_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import Pill from '../ui/Pill';
import ListLoadError from '../ui/ListLoadError';
import LoadFailedState from '../ui/LoadFailedState';
import PageSkeleton from '../ui/PageSkeleton';
import { formatCount, timeAgo } from '../../lib/formatters';
import { useSocketResource } from '../../hooks/useSocketResource';
import {
  deleteGitHubLearnedRule,
  getGitHubAutomationActivity,
  getGitHubAutomations,
  getGitHubLearnedRules,
  setGitHubNotificationCadence,
  syncGitHubNotifications,
  undoGitHubAutomationAction,
  updateGitHubAccount,
} from '../../services/apiGithub.js';
import { ACTION_LABELS, AGENT_RULE_KINDS, LEARNED_DECISION_LABELS, learnedRulePending } from './githubTriageLabels';
import GitHubAgentRules from './GitHubAgentRules';
import GitHubAgentPinForm, { describeAgentPin } from './GitHubAgentPinForm';
import useRunWithPicker from '../../hooks/useRunWithPicker';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const MODE_OPTIONS = ['disabled', 'observe', 'assist', 'autopilot'];
const MODE_LABELS = { disabled: 'Disabled', observe: 'Observe', assist: 'Assist', autopilot: 'Autopilot' };

function modeHint(account) {
  if (account.mode === 'disabled') return 'This PortOS instance does not fetch or process this account\'s notifications.';
  if (account.mode === 'observe') return 'Records a decision for each notification and marks closed, merged or folded threads done; changes nothing else on GitHub.';
  const where = account.trust === 'private'
    ? 'Text goes only to local AI providers unless you allow others in Accounts.'
    : `Text goes to the GitHub notifications provider in ${ABUSE_GUARD_PAGE_BREADCRUMB}.`;
  const assist = `Screens and sorts notifications no rule decided, marks CI noise and closed threads done. Never acts on outside or suspect threads. ${where}`;
  if (account.mode !== 'autopilot') return assist;
  const handoff = account.trust === 'private' && !account.allowAgents
    ? 'Private accounts hand threads off only after you allow agents on them below.'
    : 'Also hands outside review requests and security alerts in your PortOS apps to Untrusted:Review and dependency updates when those are on for the app, one run per app for each. Outside issues stay in the inbox. A security alert in another repo of yours starts one agent task per repo that fixes it in a pull request and merges it. Automation rules below turn kinds on or off per repo, mark them done or muted, and pick the provider.';
  return `${assist} ${handoff}`;
}

const CADENCE_TEXT = {
  'weekdays-15m': 'Every 15 minutes on weekdays',
  custom: 'On a custom schedule (Chief of Staff → System Tasks)',
  off: 'Only when you tap Run now',
};

// A Private account's agent rules only start agents once the operator allows
// it; the switch sits beside the rules so both ways are reachable from here.
function AgentAccess({ account, onAllow, saving }) {
  if (account.trust !== 'private') return null;
  const allowed = account.allowAgents === true;
  return (
    <div className={`flex flex-wrap items-center gap-2 rounded-lg border p-2.5 text-xs ${allowed ? 'border-port-border text-gray-400' : 'border-port-warning/40 bg-port-warning/10 text-gray-300'}`}>
      <p className="min-w-0 flex-1">
        {allowed
          ? 'Agents are allowed on this Private account. They use their own AI providers, not the ones this account allows.'
          : 'Rules here start no agent until you allow agents on this Private account. Agents use their own AI providers, which this account\'s provider list cannot limit.'}
      </p>
      <button
        type="button"
        onClick={() => onAllow(account.id, !allowed)}
        disabled={saving}
        aria-label={`${allowed ? 'Stop allowing agents' : 'Allow agents on this account'}: ${account.label}`}
        className={`shrink-0 rounded px-3 py-1.5 text-xs disabled:opacity-50 ${allowed ? 'border border-port-border text-gray-300' : 'bg-port-accent text-port-on-accent'}`}
      >
        {allowed ? 'Stop allowing agents' : 'Allow agents on this account'}
      </button>
    </div>
  );
}

// The provider/model/effort Resolve with agent starts from on this account
// when no agent rule pins one. Each run can still pick its own.
function AgentDefaults({ account, onSave, saving }) {
  const [editing, setEditing] = useState(false);
  const { providers } = useRunWithPicker({ preselectDefaults: false });
  const swapRef = useSwapFocus(editing);
  const defaults = account.agentDefaults || null;
  const isSet = Boolean(defaults && (defaults.provider || defaults.model || defaults.effort));
  const save = async (pin) => {
    const empty = !pin.provider && !pin.model && !pin.effort;
    if (await onSave(account.id, { agentDefaults: empty ? null : pin })) setEditing(false);
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-gray-400"><Bot size={12} aria-hidden="true" /> Agent defaults</h4>
        {!editing && (
          <button ref={swapRef} type="button" onClick={() => setEditing(true)} aria-label={`Edit agent defaults: ${account.label}`} className="inline-flex min-h-[36px] items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-gray-300">
            <Pencil size={12} aria-hidden="true" /> Edit
          </button>
        )}
      </div>
      {editing ? (
        <GitHubAgentPinForm
          ref={swapRef}
          pin={defaults}
          label={`Agent defaults for ${account.label}`}
          submitLabel={saving ? 'Saving…' : 'Save defaults'}
          busy={saving}
          onSubmit={save}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <p className="text-xs text-gray-400">
          {isSet ? describeAgentPin(defaults, providers) : 'Chief of Staff defaults'}
          {' · '}Resolve with agent starts here unless an agent rule pins its own; each run can change it.
        </p>
      )}
    </div>
  );
}

// An inbox row's Add automation rule links here with the thread's kind and
// repo, so the form opens prefilled and the link stays shareable.
const RULE_PARAMS = ['ruleAccount', 'ruleKind', 'ruleRepo'];
const RULE_REPO_RE = /^(?:\*|[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})$/;
function rulePrefillFrom(params) {
  const kind = params.get('ruleKind');
  const repo = params.get('ruleRepo') || '*';
  if (!params.get('ruleAccount') || !AGENT_RULE_KINDS.some((option) => option.value === kind) || !RULE_REPO_RE.test(repo)) return null;
  return { accountId: params.get('ruleAccount'), kind, repo };
}

function AccountCard({ account, running, onRun, onMode, savingMode, onAllowAgents, onSaveRules, savingRules, onSaveAccount, prefill, onPrefillDone }) {
  const selectId = `github-mode-${account.id}`;
  const runBlockedReason = !account.enabled ? null
    : account.mode === 'disabled' ? 'Choose a mode other than Disabled to run checks'
    : savingMode || savingRules ? 'Saving changes…' : null;
  // One guard for the Run now button and the rules editor's apply-now path, so
  // neither can start a check against stale or in-flight account settings.
  const guardedRun = (accountId) => {
    if (running || !account.enabled || runBlockedReason) return undefined;
    return onRun(accountId);
  };
  return (
    <li className="min-w-0 space-y-2 rounded-lg border border-port-border bg-port-card p-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-semibold text-white">{account.label}</h3>
          <p className="truncate font-mono text-xs text-gray-400">{account.host}</p>
        </div>
        {!account.enabled && <Pill tone="warning">Off</Pill>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-xs text-gray-400">Mode</label>
        <select
          id={selectId}
          aria-label={`Mode: ${account.label}`}
          value={account.mode}
          onChange={(event) => onMode(account.id, event.target.value)}
          disabled={savingMode}
          className="rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-white disabled:opacity-50"
        >
          {MODE_OPTIONS.map((mode) => <option key={mode} value={mode}>{MODE_LABELS[mode]}</option>)}
          {!MODE_OPTIONS.includes(account.mode) && <option value={account.mode}>{MODE_LABELS[account.mode] || account.mode}</option>}
        </select>
      </div>
      <p className="text-xs text-gray-400">{modeHint(account)}</p>
      <p className="text-xs text-gray-300">
        {account.lastSyncAt ? `Checked ${timeAgo(account.lastSyncAt)}` : 'Not checked yet'}
        {' · '}{account.needsYou} open{account.suspect ? ` · ${account.suspect} suspect` : ''}{account.pending ? ` · ${account.pending} waiting for triage` : ''}
      </p>
      {account.lastError && <p role="alert" className="break-words text-xs text-port-error">{account.lastError}</p>}
      <button
        type="button"
        onClick={() => guardedRun(account.id)}
        disabled={running || !account.enabled || !!runBlockedReason}
        aria-label={`${running ? 'Checking…' : 'Run now'}: ${account.label}`}
        className="inline-flex items-center gap-1.5 rounded border border-port-border px-3 py-1.5 text-xs text-gray-300 disabled:opacity-50"
      >
        <Play size={12} aria-hidden="true" /> {running ? 'Checking…' : 'Run now'}
      </button>
      {runBlockedReason && <p role="status" className="text-xs text-gray-400">{runBlockedReason}</p>}
      <AgentAccess account={account} onAllow={onAllowAgents} saving={savingMode} />
      <AgentDefaults account={account} onSave={onSaveAccount} saving={savingMode} />
      <GitHubAgentRules account={account} onSave={onSaveRules} saving={savingRules} prefill={prefill} onPrefillDone={onPrefillDone} onApplyNow={guardedRun} />
    </li>
  );
}

function ActivityList({ actions, onUndo, undoingId }) {
  if (!actions.length) return <p className="text-xs text-gray-500">Assist and Autopilot have not acted on anything yet.</p>;
  return (
    <ul className="divide-y divide-port-border">
      {actions.map((action) => (
        <li key={action.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2">
          <div className="min-w-0 flex-1">
            <Link to={`/devtools/github/inbox/${encodeURIComponent(action.accountId)}/${encodeURIComponent(action.threadId)}`} className="block truncate text-sm text-white">
              {action.title}
            </Link>
            <p className="truncate text-xs text-gray-400">
              {ACTION_LABELS[action.action] || action.action} · {action.repoFullName} · {timeAgo(action.at)}
            </p>
          </div>
          {action.undoable && (
            <button
              type="button"
              onClick={() => onUndo(action)}
              disabled={undoingId === action.id}
              aria-label={`Undo: ${action.title}`}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-gray-300 disabled:opacity-50"
            >
              <Undo2 size={12} aria-hidden="true" /> Undo
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function RuleList({ rules, onDelete }) {
  if (!rules.length) return <p className="text-xs text-gray-500">None yet. When you handle a thread differently than suggested, Assist remembers it for that repo and person.</p>;
  return (
    <ul className="divide-y divide-port-border">
      {rules.map((rule) => (
        <li key={rule.id} className="flex min-w-0 items-center gap-3 py-2">
          <p className="min-w-0 flex-1 break-words text-xs text-gray-300">
            <span className="font-mono">{rule.repoFullName}</span> · {rule.reason}{rule.actor ? <> · <span className="font-mono">@{rule.actor}</span></> : null}
            {' → '}<span className="text-white">{LEARNED_DECISION_LABELS[rule.decision] || rule.decision}</span>
            {rule.hits > 1 ? ` (${rule.hits}×)` : ''}
            {learnedRulePending(rule) && <span className="text-port-warning"> · after one more</span>}
          </p>
          <button type="button" onClick={() => onDelete(rule)} className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded text-gray-400 hover:text-white" aria-label={`Forget rule for ${rule.repoFullName}: ${rule.reason}${rule.actor ? `, @${rule.actor}` : ''}`}>
            <X size={14} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

const AUTOMATION_EVENTS = ['github:notifications:changed'];

// A failed read resolves to null so one broken list never hides the others.
const readAutomations = async () => {
  const [result, activity, learned] = await Promise.all([
    getGitHubAutomations({ silent: true }).catch(() => null),
    getGitHubAutomationActivity({ silent: true }).catch(() => null),
    getGitHubLearnedRules({ silent: true }).catch(() => null),
  ]);
  return { result, activity, learned };
};

export default function GitHubAutomationsTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rulePrefill = rulePrefillFrom(searchParams);
  const clearRulePrefill = () => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    RULE_PARAMS.forEach((key) => next.delete(key));
    return next;
  }, { replace: true });
  const [overview, setOverview] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [runningId, setRunningId] = useState(null);
  const [savingCadence, setSavingCadence] = useState(false);

  const [actions, setActions] = useState([]);
  const [rules, setRules] = useState([]);
  // Which list read failed on the latest load. A failed read keeps the
  // last good list on screen beside a Retry row instead of the "nothing yet"
  // copy, which would hide every Undo for actions Assist took on GitHub.
  const [failed, setFailed] = useState({ activity: false, rules: false });
  const [savingModeId, setSavingModeId] = useState(null);
  const [savingRulesId, setSavingRulesId] = useState(null);
  const [undoingId, setUndoingId] = useState(null);
  // The last finished action, for screen readers. Each action clears it first, so the same result twice is read twice.
  const [outcome, setOutcome] = useState('');
  // The account whose finished check still has to be announced, with the open count from the read that follows it.
  const checkedIdRef = useRef(null);

  // Every github:notifications:changed event reloads, and one check emits once
  // per account; useSocketResource single-flights and drops stale reads.
  const { data: loaded, refetch: load, updateData: keepData } = useSocketResource(readAutomations, { events: AUTOMATION_EVENTS });

  // Each read applies per list: a failed list keeps its last good copy.
  useEffect(() => {
    if (!loaded) return;
    const { result, activity, learned } = loaded;
    const activityOk = Array.isArray(activity?.actions);
    const rulesOk = Array.isArray(learned?.rules);
    const checked = result?.accounts.find((account) => account.id === checkedIdRef.current);
    checkedIdRef.current = null;
    if (checked) setOutcome(`Checked ${checked.label}: ${formatCount(checked.needsYou)} open`);
    setFailed({ activity: !activityOk, rules: !rulesOk });
    if (activityOk) setActions(activity.actions);
    if (rulesOk) setRules(learned.rules);
    if (!result) {
      setLoadFailed(true);
      return;
    }
    setLoadFailed(false);
    setOverview(result);
  }, [loaded]);

  // A local mutation result is newer than any read already in flight; an identity
  // update makes that read obsolete without touching the loaded snapshot.
  const supersedeReads = () => keepData((prev) => prev);

  const runNow = async (accountId) => {
    setRunningId(accountId);
    setOutcome('');
    // A failed check is recorded on the account and shown on its card.
    const synced = await syncGitHubNotifications(accountId).catch(() => null);
    setRunningId(null);
    if (synced) checkedIdRef.current = accountId;
    await load();
  };

  const changeAccount = async (accountId, patch) => {
    setSavingModeId(accountId);
    const updated = await updateGitHubAccount(accountId, patch).catch(() => null);
    setSavingModeId(null);
    if (!updated) return false;
    supersedeReads();
    setOverview((prev) => ({
      ...prev,
      accounts: prev.accounts.map((account) => (account.id === accountId
        ? { ...account, mode: updated.mode, allowAgents: updated.allowAgents === true, agentDefaults: updated.agentDefaults || null }
        : account)),
    }));
    return true;
  };
  const changeMode = (accountId, mode) => changeAccount(accountId, { mode });
  const allowAgents = (accountId, allow) => changeAccount(accountId, { allowAgents: allow });

  const saveRules = async (accountId, agentRules) => {
    setSavingRulesId(accountId);
    const updated = await updateGitHubAccount(accountId, { agentRules }).catch(() => null);
    setSavingRulesId(null);
    if (!updated) return false;
    supersedeReads();
    setOverview((prev) => ({ ...prev, accounts: prev.accounts.map((account) => (account.id === accountId ? { ...account, agentRules: updated.agentRules || [] } : account)) }));
    return true;
  };

  const undo = async (action) => {
    setUndoingId(action.id);
    setOutcome('');
    const undone = await undoGitHubAutomationAction(action.id).catch(() => null);
    setUndoingId(null);
    if (!undone) return;
    setOutcome(`Undone: ${action.title}`);
    await load();
  };

  const forgetRule = async ({ id, repoFullName }) => {
    setOutcome('');
    const removed = await deleteGitHubLearnedRule(id).catch(() => null);
    if (!removed) return;
    supersedeReads();
    setRules((prev) => prev.filter((rule) => rule.id !== id));
    setOutcome(`Forgot the rule for ${repoFullName}`);
  };

  const toggleCadence = async () => {
    setSavingCadence(true);
    const next = overview.cadence === 'weekdays-15m' ? 'off' : 'weekdays-15m';
    const updated = await setGitHubNotificationCadence(next).catch(() => null);
    setSavingCadence(false);
    if (updated) { supersedeReads(); setOverview(updated); }
  };

  if (loadFailed && !overview) return <LoadFailedState title="Could not load GitHub automations." hint="Retry the local read." onRetry={load} />;
  if (!overview) return <PageSkeleton label="Loading GitHub automations" titleWidthClass="w-40" showAction={false} cards={2} />;

  return (
    <div className="min-w-0 space-y-4">
      <p role="status" className="sr-only">{outcome}</p>
      {loadFailed && <ListLoadError what="the latest GitHub automation status" onRetry={load} />}
      <section className="space-y-2 rounded-lg border border-port-border bg-port-card p-4" aria-label="Notification check schedule">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-semibold text-white">Notification check</h2>
            <p className="text-xs text-gray-400">{CADENCE_TEXT[overview.cadence] || CADENCE_TEXT.off}</p>
          </div>
          <button
            type="button"
            onClick={toggleCadence}
            disabled={savingCadence || overview.cadence === 'custom'}
            className="port-studio-btn port-studio-btn-primary shrink-0"
          >
            {overview.cadence === 'weekdays-15m' ? 'Turn off schedule' : 'Check every 15 min on weekdays'}
          </button>
        </div>
        <p className="text-xs text-gray-500">
          Each check applies fixed rules first. Only accounts in Assist or Autopilot use AI, and only for notifications no rule decided.
          {overview.lastSummary ? ` Last run: ${overview.lastSummary}.` : ''}
        </p>
      </section>

      {overview.accounts.length === 0 ? (
        <p className="rounded-lg border border-port-border bg-port-card p-4 text-sm text-gray-400">
          No GitHub accounts yet. <Link to="/devtools/github/accounts" className="text-port-accent">Add one</Link>
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 @3xl/page:grid-cols-2">
          {overview.accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              running={runningId === account.id}
              onRun={runNow}
              onMode={changeMode}
              savingMode={savingModeId === account.id}
              onAllowAgents={allowAgents}
              onSaveRules={saveRules}
              savingRules={savingRulesId === account.id}
              onSaveAccount={changeAccount}
              prefill={rulePrefill?.accountId === account.id ? rulePrefill : null}
              onPrefillDone={clearRulePrefill}
            />
          ))}
        </ul>
      )}

      <section className="space-y-2 rounded-lg border border-port-border bg-port-card p-4" aria-label="Recent Assist actions">
        <h2 className="font-semibold text-white">Recent actions</h2>
        {failed.activity && <ListLoadError what="recent actions" onRetry={load} />}
        {(!failed.activity || actions.length > 0) && <ActivityList actions={actions} onUndo={undo} undoingId={undoingId} />}
      </section>

      <section className="space-y-2 rounded-lg border border-port-border bg-port-card p-4" aria-label="Learned rules">
        <h2 className="font-semibold text-white">Learned rules</h2>
        {failed.rules && <ListLoadError what="learned rules" onRetry={load} />}
        {(!failed.rules || rules.length > 0) && <RuleList rules={rules} onDelete={forgetRule} />}
      </section>
    </div>
  );
}
