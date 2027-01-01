import { useEffect, useId, useState } from 'react';
import { Bot, Pencil, Plus, X } from '../icons';
import ProviderModelSelector from '../ProviderModelSelector';
import useRunWithPicker from '../../hooks/useRunWithPicker';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { focusGroup } from '../../lib/a11yKeyboard.js';
import { formatCount } from '../../lib/formatters';
import { AGENT_RULE_KINDS, REASON_RULE_KIND_VALUES, RULE_ACTIONS, actionsForKind, agentNeverRuns, ruleActionOf } from './githubTriageLabels';
import { describeAgentPin } from './GitHubAgentPinForm';
import { MergeOptions, DEFAULT_MERGE_METHOD, MERGE_METHOD_LABELS } from '../apps/tabs/PullRequestActionControls';
import { isPullRequestAgentAction } from '../../../../server/lib/github/pullRequestActions.js';

const ALL_REPOS = '*';
const OTHER_REPO = '__other__';
const OTHER_OWNER = '__owner__';
const OWNER_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/(?:\*|[A-Za-z0-9_.-]{1,100})$/;

const newRuleId = () => `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const repoLabel = (repo) => (repo === ALL_REPOS ? 'All repos' : repo.endsWith('/*') ? `${repo.slice(0, -2)} (all repos)` : repo);

const actionLabel = (action) => RULE_ACTIONS.find((option) => option.value === action)?.label || action;

const ruleNeverRuns = (rule) => ruleActionOf(rule) === 'agent' && agentNeverRuns(rule.kind);

function pinLabel(rule, providers) {
  const action = ruleActionOf(rule);
  if (ruleNeverRuns(rule)) return `${actionLabel(action)} · never runs for this kind`;
  if (action === 'merge') return `${actionLabel(action)} · ${MERGE_METHOD_LABELS[rule.mergeMethod || DEFAULT_MERGE_METHOD]}${rule.deleteBranch ? ' · delete branch' : ''}`;
  return action === 'agent' || isPullRequestAgentAction(action) ? `${actionLabel(action)} · ${describeAgentPin(rule, providers)}` : actionLabel(action);
}

// Open threads a rule for this kind and repo would match now, from the
// server's per-kind counts: repo > owner > all. Done and mute never touch threads a pinned
// triage rule decided, so they count only `actionable`.
function ruleMatchCount({ openByKind, rules, editingId, kind, repo, action }) {
  if (!Array.isArray(openByKind)) return null;
  const metric = action === 'done' || action === 'mute' ? 'actionable' : 'total';
  const byReason = REASON_RULE_KIND_VALUES.includes(kind);
  const ofKind = openByKind.filter((entry) => (byReason ? entry.reasonKind : entry.kind) === kind);
  const scope = repo.toLowerCase();
  const other = rules.filter((rule) => rule.kind === kind && rule.id !== editingId).map((rule) => rule.repo.toLowerCase());
  return ofKind.filter((entry) => {
    const name = entry.repo.toLowerCase();
    const owner = `${name.split('/')[0]}/*`;
    if (scope === ALL_REPOS) return !other.includes(name) && !other.includes(owner);
    if (scope.endsWith('/*')) return owner === scope && !other.includes(name);
    return name === scope;
  }).reduce((sum, entry) => sum + entry[metric], 0);
}

// Whether a run of this account now would carry out the rule's action.
const actsNow = (mode, action) => (action === 'agent' || action === 'merge' || isPullRequestAgentAction(action) ? mode === 'autopilot' : (action === 'done' || action === 'mute') && (mode === 'assist' || mode === 'autopilot'));

function RuleForm({ rule, repos, rules, account, takenKeys, onCancel, onSubmit, saving, ref }) {
  const formId = useId();
  const picker = useRunWithPicker({ preselectDefaults: false, seed: rule });
  const [kind, setKind] = useState(rule?.kind || AGENT_RULE_KINDS[0].value);
  const owners = [...new Set(repos.map((name) => name.split('/')[0].toLowerCase()))].sort();
  const ownerRule = rule?.repo?.endsWith('/*');
  const knownRepo = !rule || rule.repo === ALL_REPOS || repos.includes(rule.repo) || (ownerRule && owners.includes(rule.repo.slice(0, -2).toLowerCase()));
  const [repoChoice, setRepoChoice] = useState(rule ? (knownRepo ? (ownerRule ? rule.repo.toLowerCase() : rule.repo) : ownerRule ? OTHER_OWNER : OTHER_REPO) : ALL_REPOS);
  const [otherRepo, setOtherRepo] = useState(knownRepo ? '' : ownerRule ? rule.repo.slice(0, -2) : rule?.repo || '');
  const [chosenAction, setAction] = useState(rule ? ruleActionOf(rule) : 'agent');
  const [applyNow, setApplyNow] = useState(false);
  const [mergeMethod, setMergeMethod] = useState(rule?.mergeMethod || DEFAULT_MERGE_METHOD);
  const [deleteBranch, setDeleteBranch] = useState(rule?.deleteBranch === true);
  const options = actionsForKind(kind);
  // A kind that cannot take the chosen action falls back to its first one, except
  // that a refused agent becomes Leave so saving never starts marking threads done.
  const fallback = chosenAction === 'agent' && agentNeverRuns(kind) ? 'leave' : options[0].value;
  const action = options.some((option) => option.value === chosenAction) ? chosenAction : fallback;
  const agent = action === 'agent' || isPullRequestAgentAction(action);

  const repo = repoChoice === OTHER_REPO ? otherRepo.trim() : repoChoice === OTHER_OWNER ? `${otherRepo.trim()}/*` : repoChoice;
  const repoValid = repoChoice === OTHER_OWNER ? OWNER_RE.test(otherRepo.trim()) : repo === ALL_REPOS || REPO_RE.test(repo);
  const clash = takenKeys.has(`${kind}#${repo.toLowerCase()}`);
  const matches = repoValid ? ruleMatchCount({ openByKind: account.openByKind, rules, editingId: rule?.id, kind, repo, action }) : null;
  const canApplyNow = matches > 0 && actsNow(account.mode, action);
  const submit = (event) => {
    event.preventDefault();
    if (!repoValid || clash || saving || (agent && picker.loading)) return;
    onSubmit({
      id: rule?.id || newRuleId(),
      kind,
      repo,
      action,
      ...(agent ? { provider: picker.pin.provider || null, model: picker.pin.model || null, effort: picker.pin.effort || null } : {}),
      ...(action === 'merge' ? { mergeMethod, deleteBranch } : {}),
    }, { applyNow: canApplyNow && applyNow });
  };

  return (
    <form ref={ref} onSubmit={submit} className="space-y-3 rounded-lg border border-port-border bg-port-bg p-3" aria-label={rule?.id ? 'Edit automation rule' : 'New automation rule'}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label htmlFor={`${formId}-kind`} className="space-y-1 text-xs text-gray-400">
          <span className="block">When I get</span>
          <select id={`${formId}-kind`} value={kind} onChange={(event) => setKind(event.target.value)} className="w-full rounded border border-port-border bg-port-card px-2 py-1.5 text-sm text-white">
            {AGENT_RULE_KINDS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label htmlFor={`${formId}-repo`} className="space-y-1 text-xs text-gray-400">
          <span className="block">In</span>
          <select id={`${formId}-repo`} value={repoChoice} onChange={(event) => setRepoChoice(event.target.value)} className="w-full rounded border border-port-border bg-port-card px-2 py-1.5 text-sm text-white">
            <option value={ALL_REPOS}>All repos</option>
            <optgroup label="Accounts and organizations">
              {owners.map((owner) => <option key={owner} value={`${owner}/*`}>{owner} (all repos)</option>)}
              <option value={OTHER_OWNER}>Another account or organization…</option>
            </optgroup>
            {repos.map((name) => <option key={name} value={name}>{name}</option>)}
            <option value={OTHER_REPO}>Another repo…</option>
          </select>
        </label>
        <label htmlFor={`${formId}-action`} className="space-y-1 text-xs text-gray-400">
          <span className="block">Then</span>
          <select id={`${formId}-action`} value={action} onChange={(event) => setAction(event.target.value)} className="w-full rounded border border-port-border bg-port-card px-2 py-1.5 text-sm text-white">
            {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      </div>
      {(repoChoice === OTHER_REPO || repoChoice === OTHER_OWNER) && (
        <label htmlFor={`${formId}-other`} className="block space-y-1 text-xs text-gray-400">
          <span className="block">{repoChoice === OTHER_OWNER ? 'Account or organization name' : 'Repo (owner/name)'}</span>
          <input id={`${formId}-other`} value={otherRepo} onChange={(event) => setOtherRepo(event.target.value)} placeholder={repoChoice === OTHER_OWNER ? 'owner' : 'owner/repo'} autoComplete="off" className="w-full rounded border border-port-border bg-port-card px-2 py-1.5 font-mono text-sm text-white" />
        </label>
      )}
      {agent && (
        <div className="space-y-1">
          <span className="flex items-center gap-1.5 text-xs text-gray-400"><Bot size={12} aria-hidden="true" /> Run with</span>
          <ProviderModelSelector {...picker.selectorProps} compact />
        </div>
      )}
      <p className="text-xs text-gray-500">{AGENT_RULE_KINDS.find((option) => option.value === kind)?.hint}</p>
      {action === 'merge' && <div className="flex flex-wrap items-center gap-2">
        <MergeOptions idPrefix={formId} subject="automation" method={mergeMethod} onMethodChange={setMergeMethod}
          deleteBranch={deleteBranch} onDeleteBranchChange={setDeleteBranch} disabled={saving} />
      </div>}
      {matches !== null && (
        <p className="text-xs text-gray-300">
          {matches === 1 ? 'Matches 1 open thread now.' : `Matches ${formatCount(matches)} open threads now.`}
        </p>
      )}
      {canApplyNow && (
        <label htmlFor={`${formId}-apply`} className="flex items-center gap-2 text-xs text-gray-300">
          <input id={`${formId}-apply`} type="checkbox" checked={applyNow} onChange={(event) => setApplyNow(event.target.checked)} />
          Apply to {matches === 1 ? 'this 1' : `these ${formatCount(matches)}`} now
        </label>
      )}
      {clash && <p role="alert" className="text-xs text-port-error">There is already a rule for this kind of notification in {repoLabel(repo)}.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving || !repoValid || clash || (agent && picker.loading)} className="port-studio-btn port-studio-btn-primary">
          {saving ? 'Saving…' : 'Save rule'}
        </button>
        <button type="button" onClick={onCancel} className="rounded border border-port-border px-3 py-1.5 text-xs text-gray-300">Cancel</button>
      </div>
    </form>
  );
}

/**
 * One account's automation rules: for each kind of notification, in one repo
 * an account/organization or all repos, whether Assist and Autopilot mark it done, mute it, leave it,
 * or (Autopilot) start a CoS agent and on which provider, model and effort. A
 * repo's own rule wins over its owner rule, then All repos. `prefill` ({ kind, repo }) opens
 * a new rule from an inbox row; `onApplyNow` runs the account's check at once.
 */
export default function GitHubAgentRules({ account, onSave, saving, prefill = null, onPrefillDone, onApplyNow }) {
  const [editingState, setEditing] = useState(null);
  // A row's Add automation rule opens a new rule for its kind and repo.
  // It starts on Mark done, the usual reason to add one from a row.
  const editing = editingState || (prefill ? { id: null, kind: prefill.kind, repo: prefill.repo, action: prefill.kind === 'dependabot-pr' ? 'merge' : prefill.kind === 'security-alert' ? 'agent' : 'done' } : null);
  const close = () => {
    setEditing(null);
    onPrefillDone?.();
  };
  const adding = Boolean(editing && !editing.id);
  const swapRef = useSwapFocus(adding);
  // A link can land far above the form it filled in, and the accounts load after the navigation.
  const prefillKey = prefill ? `${prefill.kind}#${prefill.repo}` : null;
  useEffect(() => {
    const form = swapRef.current;
    if (!prefillKey || !form) return;
    form.scrollIntoView({ block: 'center' });
    const focused = document.activeElement;
    // Never take focus from something the user has moved to meanwhile.
    if (!focused || focused === document.body || focused.id === 'main-content') focusGroup(form);
  }, [prefillKey, swapRef]);
  const rules = account.agentRules || [];
  // Built-in rules apply until the operator saves a rule for the same kind and repo.
  const defaults = (account.defaultAgentRules || []).filter((rule) => !rules.some((entry) => entry.kind === rule.kind && entry.repo.toLowerCase() === rule.repo.toLowerCase()));
  const { providers } = useRunWithPicker({ preselectDefaults: false });
  const repos = account.repos || [];
  const kindLabel = (kind) => AGENT_RULE_KINDS.find((option) => option.value === kind)?.label || kind;

  const save = async (next, { applyNow = false } = {}) => {
    const saved = await onSave(account.id, next);
    if (!saved) return;
    close();
    if (applyNow) onApplyNow?.(account.id);
  };
  const upsert = (rule, options) => save(rules.some((entry) => entry.id === rule.id) ? rules.map((entry) => (entry.id === rule.id ? rule : entry)) : [...rules, rule], options);
  const remove = (id) => save(rules.filter((rule) => rule.id !== id));
  const takenKeys = new Set(rules.filter((rule) => rule.id !== editing?.id).map((rule) => `${rule.kind}#${rule.repo.toLowerCase()}`));

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Automation rules</h4>
        {!editing && (
          <button ref={swapRef} type="button" onClick={() => setEditing({ id: null })} aria-label={`Add rule: ${account.label}`} className="inline-flex items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-gray-300">
            <Plus size={12} aria-hidden="true" /> Add rule
          </button>
        )}
      </div>
      <p className="text-xs text-gray-500">Scope rules to an account or organization to cover its repos, including future ones. Specific repo rules override account or organization rules, which override All repos.</p>
      {account.mode !== 'autopilot' && rules.length > 0 && (
        <p className="text-xs text-port-warning">
          {account.mode === 'assist'
            ? 'Assist follows the done and mute rules; Autopilot also runs reviews and merges ready Dependabot PRs.'
            : `Assist and Autopilot follow these rules. This account is in ${account.mode === 'disabled' ? 'Disabled' : 'Observe'}, so nothing happens on its own yet.`}
        </p>
      )}
      {defaults.length > 0 && (
        <ul className="divide-y divide-port-border" aria-label="Default rules">
          {defaults.map((rule) => (
            <li key={rule.id} className="flex min-h-[60px] min-w-0 items-center gap-2 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-white">{kindLabel(rule.kind)} · {repoLabel(rule.repo)}</p>
                <p className="truncate text-xs text-port-success">{actionLabel(rule.action)} · default</p>
              </div>
              {!editing && (
                <button type="button" onClick={() => setEditing({ id: null, kind: rule.kind, repo: rule.repo, action: rule.action })} className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded px-2 text-xs text-gray-400 hover:text-white" aria-label={`Override default ${kindLabel(rule.kind)} rule: ${account.label}`}>
                  Override
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {rules.length === 0 && !editing && (
        <p className="text-xs text-port-text-muted">
          {account.trust === 'private' && !account.allowAgents
            ? 'No custom rules: Private accounts do not hand threads off to agents until you allow agents above; outside issues and review requests stay in the inbox. Add a rule here or from any inbox row.'
            : 'No custom rules: in Autopilot, security alerts in your owned repos (including outside managed apps) and outside review requests in your apps go to their usual agents when those app automations are enabled, while outside issues and other review requests stay in the inbox. Add a rule here or from any inbox row.'}
        </p>
      )}
      {rules.length > 0 && (
        <ul className="divide-y divide-port-border">
          {rules.map((rule) => (editing?.id === rule.id ? (
            <li key={rule.id} className="py-2">
              <RuleForm rule={rule} repos={repos} rules={rules} account={account} takenKeys={takenKeys} onCancel={close} onSubmit={upsert} saving={saving} />
            </li>
          ) : (
            <li key={rule.id} className="flex min-w-0 items-center gap-2 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-white">{kindLabel(rule.kind)} · <span className={rule.repo === ALL_REPOS ? '' : 'font-mono'}>{repoLabel(rule.repo)}</span></p>
                <p className={`truncate text-xs ${ruleNeverRuns(rule) ? 'text-port-warning' : ruleActionOf(rule) === 'leave' ? 'text-gray-400' : 'text-port-success'}`}>{pinLabel(rule, providers)}</p>
              </div>
              <button type="button" onClick={() => setEditing(rule)} disabled={Boolean(editing)} className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded text-gray-400 hover:text-white disabled:opacity-40" aria-label={`Edit ${kindLabel(rule.kind)} rule for ${repoLabel(rule.repo)}: ${account.label}`}>
                <Pencil size={14} aria-hidden="true" />
              </button>
              <button type="button" onClick={() => remove(rule.id)} disabled={saving} className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded text-gray-400 hover:text-white disabled:opacity-40" aria-label={`Remove ${kindLabel(rule.kind)} rule for ${repoLabel(rule.repo)}: ${account.label}`}>
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          )))}
        </ul>
      )}
      {adding && (
        <RuleForm ref={swapRef} key={`${editing.kind || ''}#${editing.repo || ''}`} rule={editing.kind ? editing : null} repos={repos} rules={rules} account={account} takenKeys={takenKeys} onCancel={close} onSubmit={upsert} saving={saving} />
      )}
    </div>
  );
}
