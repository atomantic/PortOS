/**
 * Board game rules spec editor: the machine-playable rules as JSON, with live issue checking, a readable summary, a starter spec and the AI translator.
 *
 * The rulebook is for people; this spec is what the Play and Simulate tabs
 * run. The editor keeps unsaved text locally (a draft can be invalid JSON
 * mid-edit); Save sends the parsed spec, the server checks its shape, and
 * the reference checker below names every dangling id before the engine
 * would refuse to start. An empty editor saves as "no rules".
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Save } from '../icons';
import TabletopWriterPanel from './TabletopWriterPanel.jsx';
import toast from '../ui/Toast';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { checkTabletopRules, starterTabletopRules, TABLETOP_PASS_ACTION, TABLETOP_RULES_GRAMMAR } from '../../lib/tabletop.js';
import { setTabletopRules } from '../../services/apiTabletop.js';

const silent = { silent: true };
const BUTTON = 'inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50';

const format = (rules) => (rules ? JSON.stringify(rules, null, 2) : '');

// Parse the editor text: `{ rules }` (null for empty), or `{ error }`.
function parse(text) {
  if (!text.trim()) return { rules: null };
  try {
    const rules = JSON.parse(text);
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return { error: 'The spec must be a JSON object' };
    return { rules };
  } catch (err) {
    return { error: `Not valid JSON: ${err.message}` };
  }
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// RulesSummary reads these fields directly. The reference checker treats a
// missing list as empty, so it cannot report them; they are errors here, and
// the summary only renders once they are all present.
const LIST_KEYS = ['resources', 'zones', 'actions', 'cards'];
function structuralIssues(rules) {
  const issues = [];
  const fail = (path, message) => issues.push({ path, message, severity: 'error' });
  const checkEntries = (path, entries) => entries.forEach((entry, i) => {
    if (!isObject(entry)) fail(`${path}[${i}]`, 'Must be an object');
  });
  LIST_KEYS.forEach((key) => {
    if (!Array.isArray(rules[key])) fail(key, 'Must be a list');
    else checkEntries(key, rules[key]);
  });
  if (!isObject(rules.turn) || !Array.isArray(rules.turn.phases)) fail('turn.phases', 'Must be a list');
  else {
    rules.turn.phases.forEach((phase, i) => {
      if (!isObject(phase)) return fail(`turn.phases[${i}]`, 'Must be an object');
      if (!Array.isArray(phase.start)) fail(`turn.phases[${i}].start`, 'Must be a list');
      if (!Array.isArray(phase.actions)) fail(`turn.phases[${i}].actions`, 'Must be a list');
    });
  }
  if (!isObject(rules.end)) fail('end', 'Must be an object');
  else {
    if (typeof rules.end.maxRounds !== 'number') fail('end.maxRounds', 'Must be a number');
    if (!Array.isArray(rules.end.triggers)) fail('end.triggers', 'Must be a list');
  }
  return issues;
}

// The checker expects the spec's shape; a mis-shaped draft reports that
// instead of crashing the panel (the server names the exact field on Save).
function issuesFor(rules, game) {
  if (!rules) return [];
  const structural = structuralIssues(rules);
  if (structural.length) return structural;
  try {
    return checkTabletopRules(rules, game);
  } catch {
    return [{ path: '', message: 'The spec is not in the expected shape — Save to see which field the server rejects', severity: 'error' }];
  }
}

export default function TabletopRulesPanel({ game, mutate, onDirtyChange, writer }) {
  const saved = format(game.rules);
  const [text, setText] = useState(saved);
  const [base, setBase] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [showGrammar, setShowGrammar] = useState(false);

  const [confirmingTemplate, setConfirmingTemplate] = useState(false);

  // A save from elsewhere (another tab) replaces a clean editor. Held off while
  // our own save runs, or undoing back to the old text mid-save would be lost.
  if (!saving && saved !== base && text === base) {
    setBase(saved);
    setText(saved);
  }

  const parsed = useMemo(() => parse(text), [text]);
  const issues = useMemo(() => (parsed.error ? [] : issuesFor(parsed.rules, game)), [parsed, game]);
  const errors = issues.filter((i) => i.severity === 'error');
  const dirty = text !== saved;
  useEffect(() => {
    onDirtyChange?.('rules', dirty);
    return () => onDirtyChange?.('rules', false);
  }, [dirty, onDirtyChange]);

  const save = async () => {
    if (parsed.error || saving) return;
    setSaving(true);
    setConfirmingTemplate(false);
    const submitted = text;
    const next = await mutate(() => setTabletopRules(game.id, parsed.rules, silent), parsed.rules ? 'Rules saved' : 'Rules cleared');
    setSaving(false);
    if (next) {
      const formatted = format(next.rules);
      setBase(formatted);
      // Adopt the server's formatting, unless the user kept typing mid-save.
      setText((current) => (current === submitted ? formatted : current));
    }
  };

  const loadTemplate = () => {
    setText(JSON.stringify(starterTabletopRules(game), null, 2));
    setConfirmingTemplate(false);
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <TabletopWriterPanel
        writer={writer}
        confirmReplace={dirty}
        game={game}
        target="rules"
        placeholder="Translate the rulebook into a playable rules spec. Keep the card effects close to their printed text."
        onAdd={(proposal) => {
          setText(JSON.stringify(proposal.rules, null, 2));
          toast.success('Proposed rules loaded — review and Save');
          return true;
        }}
      />

      <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto font-semibold text-white">Rules spec</h2>
          <button type="button" onClick={() => (dirty ? setConfirmingTemplate(true) : loadTemplate())} className={BUTTON}>
            Start from template
          </button>
          <button type="button" onClick={() => setShowGrammar((v) => !v)} className={BUTTON} aria-expanded={showGrammar}>
            {showGrammar ? 'Hide format' : 'Show format'}
          </button>
          <button type="button" onClick={() => { setText(saved); setConfirmingTemplate(false); }} disabled={!dirty} className={BUTTON}>Revert</button>
          <button
            type="button"
            onClick={save}
            disabled={!dirty || saving || Boolean(parsed.error)}
            className="port-btn port-btn-primary min-h-[44px] gap-2"
          >
            <Save className="h-4 w-4" aria-hidden="true" /> {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
        {confirmingTemplate ? (
          <InlineConfirmRow
            question="Replace your unsaved rules with the template?"
            confirmText="Replace"
            onConfirm={loadTemplate}
            onCancel={() => setConfirmingTemplate(false)}
          />
        ) : null}
        <p className="text-xs text-gray-500">
          The rulebook is for players; this spec is what Play and Simulate run. Component ids for card rules are listed on each component.
          {dirty ? ' Unsaved changes.' : ''}
        </p>
        {showGrammar ? (
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-port-bg p-3 text-xs text-gray-300">{TABLETOP_RULES_GRAMMAR}</pre>
        ) : null}
        <label htmlFor="tabletop-rules-json" className="sr-only">Rules spec JSON</label>
        <textarea
          id="tabletop-rules-json"
          value={text}
          onChange={(e) => setText(e.target.value)}
          spellCheck={false}
          rows={24}
          placeholder="No rules yet — start from the template or draft them with AI."
          className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 font-mono text-xs text-white"
        />
        <IssueList parsed={parsed} issues={issues} errors={errors} />
      </section>

      {parsed.rules && !errors.length ? <RulesSummary rules={parsed.rules} /> : null}
    </div>
  );
}

function IssueList({ parsed, issues, errors }) {
  if (parsed.error) {
    return <p role="alert" className="flex items-start gap-2 text-sm text-port-error"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{parsed.error}</p>;
  }
  if (!parsed.rules) return null;
  if (!issues.length) {
    return <p className="flex items-center gap-2 text-sm text-port-success"><Check className="h-4 w-4" aria-hidden="true" /> No issues — ready to play.</p>;
  }
  return (
    <div>
      <p className="mb-1 text-sm text-gray-300">
        {errors.length ? `${errors.length} error${errors.length === 1 ? '' : 's'} (the game can't start until fixed)` : 'Playable'}
        {issues.length > errors.length ? ` · ${issues.length - errors.length} warning${issues.length - errors.length === 1 ? '' : 's'}` : ''}
      </p>
      <ul className="space-y-1 text-xs">
        {issues.map((issue, i) => (
          <li key={`${issue.path}-${i}`} className={issue.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>
            <span className="font-mono">{issue.path || 'spec'}</span>: {issue.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Normalizes every access the summary makes, so a spec that slips past the
// structural check still cannot throw during render.
const asList = (v) => (Array.isArray(v) ? v : []);

function RulesSummary({ rules }) {
  const resources = asList(rules.resources);
  const zones = asList(rules.zones);
  const actions = asList(rules.actions);
  const cards = asList(rules.cards);
  const phases = asList(rules.turn?.phases);
  const end = rules.end && typeof rules.end === 'object' ? rules.end : {};
  const triggers = asList(end.triggers);
  const actionName = (id) => (id === TABLETOP_PASS_ACTION ? 'pass' : actions.find((a) => a?.id === id)?.name || id);
  return (
    <section className="grid gap-4 rounded-xl border border-port-border bg-port-card p-4 text-sm md:grid-cols-2" aria-label="Rules summary">
      <div className="min-w-0">
        <h3 className="mb-1 font-semibold text-white">Turn</h3>
        <ol className="list-decimal space-y-1 pl-5 text-gray-300">
          {phases.map((p, i) => {
            const start = asList(p?.start);
            const phaseActions = asList(p?.actions);
            return (
              <li key={p?.id ?? i}>
                {p?.name}{start.length ? ` (${start.length} automatic effect${start.length === 1 ? '' : 's'})` : ''}
                {phaseActions.length ? ` — ${phaseActions.map(actionName).join(', ')}${p.limit ? `, up to ${p.limit}` : ''}` : ''}
              </li>
            );
          })}
        </ol>
      </div>
      <div className="min-w-0 space-y-2 text-gray-300">
        <div><span className="text-white">Resources:</span> {resources.map((r) => r?.name).join(', ') || 'none'}</div>
        <div><span className="text-white">Zones:</span> {zones.map((z) => `${z?.name} (${z?.owner === 'player' ? 'each player' : 'shared'}, ${z?.visibility})`).join(', ') || 'none'}</div>
        <div><span className="text-white">Card rules:</span> {cards.length}</div>
        <div>
          <span className="text-white">End:</span> after {end.maxRounds} rounds
          {triggers.length ? ` or when ${triggers.length} condition${triggers.length === 1 ? '' : 's'} trigger` : ''}
          {end.scoreResource ? `; ${end.lowestWins ? 'lowest' : 'highest'} ${resources.find((r) => r?.id === end.scoreResource)?.name || end.scoreResource} wins` : ''}
        </div>
      </div>
    </section>
  );
}
