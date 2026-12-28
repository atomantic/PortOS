/** Settings › House Rules: the owner's reusable prompt lines, the rules that reasons on takes suggest, and each model's keep rate. */
import { useId, useState } from 'react';
import { RULE_TEXT_MAX, leavesOutSpeech } from '../../../../server/lib/productionRules/houseRules.js';
import { SILENT_TAG, takeReason } from '../../../../server/lib/productionRules/takeReasons.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import { useSocketResource } from '../../hooks/useSocketResource';
import { plural } from '../../lib/formatters';
import { createProductionRule, deleteProductionRule, getProductionRules, updateProductionRule } from '../../services/apiProductionRules';
import { Trash2 } from '../icons';
import RuleSuggestion from '../media/RuleSuggestion.jsx';
import Banner from '../ui/Banner';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import InlineStatus from '../ui/InlineStatus';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import KeepRates from './KeepRates.jsx';

const EVENTS = ['production-rules:changed', 'production-rules:reasons'];
const APPLIES_TO = [['both', 'Stills and clips'], ['still', 'Stills'], ['clip', 'Clips']];
const FIELD = 'rounded border border-port-border bg-port-bg px-2 py-1.5 text-base sm:text-sm';
const CHECK = 'flex min-h-[44px] items-center gap-2 text-sm pointer-fine:sm:min-h-0';

const withSilent = (tags, on) => [...tags.filter((tag) => tag !== SILENT_TAG), ...(on ? [SILENT_TAG] : [])];

/** Where a rule goes: stills, clips or both, and whether shots with a voice go without it. */
function RuleScope({ id, rule, disabled, onChange }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <label htmlFor={`${id}-applies`} className="sr-only">Goes to</label>
      <select id={`${id}-applies`} className={`${FIELD} min-h-[44px] pointer-fine:sm:min-h-0`} value={rule.appliesTo} disabled={disabled}
        onChange={(event) => onChange({ appliesTo: event.target.value })}>
        {APPLIES_TO.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <label htmlFor={`${id}-silent`} className={CHECK}>
        <input id={`${id}-silent`} type="checkbox" className="h-4 w-4" checked={leavesOutSpeech(rule)} disabled={disabled}
          onChange={(event) => onChange({ tags: withSilent(rule.tags, event.target.checked) })} />
        Leave out of shots where someone sings or speaks
      </label>
    </div>
  );
}

function originOf({ source, takes }) {
  const reason = takeReason(source?.reason);
  if (reason) return `From ${plural(takes, 'take')} turned down for \u201c${reason.label}\u201d`;
  return source?.by === 'agent' ? 'Added by an agent' : null;
}

function RuleRow({ rule, confirming, onAskDelete, onCancelDelete, onDelete, onSave }) {
  const id = useId();
  const [save, saving] = useAsyncAction((patch) => onSave(rule.id, patch), { errorMessage: 'Could not save the house rule' });
  const [remove, removing] = useAsyncAction(() => onDelete(rule.id), { errorMessage: 'Could not delete the house rule' });
  const [emptied, setEmptied] = useState(false);
  const commit = (typed) => {
    const text = typed.trim();
    setEmptied(!text);
    if (text && text !== rule.text) save({ text });
  };
  const origin = originOf(rule);
  return (
    <li className="space-y-2 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex items-start gap-2">
        <label htmlFor={`${id}-on`} className="flex min-h-[44px] min-w-[44px] items-center justify-center pointer-fine:sm:min-h-[34px] pointer-fine:sm:min-w-6">
          <input id={`${id}-on`} type="checkbox" className="h-4 w-4" checked={rule.enabled} disabled={saving} onChange={(event) => save({ enabled: event.target.checked })} />
          <span className="sr-only">Use this rule: {rule.text}</span>
        </label>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-text`} className="sr-only">Rule text</label>
          <LimitedTextarea id={`${id}-text`} autoSize rows={1} limit={RULE_TEXT_MAX} value={rule.text} className={`${FIELD} w-full ${rule.enabled ? '' : 'text-port-text-muted'}`}
            onChange={() => setEmptied(false)} onCommit={commit} />
          {emptied && <p role="alert" className="mt-1 text-xs text-port-error">A rule needs text, so the old text is back. To remove the rule, delete it.</p>}
        </div>
        <button type="button" className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted hover:text-port-error pointer-fine:sm:min-h-[34px] pointer-fine:sm:min-w-[34px]" aria-label={`Delete rule: ${rule.text}`} title="Delete" disabled={removing} onClick={() => onAskDelete(rule.id)}><Trash2 size={16} aria-hidden="true" /></button>
      </div>
      {confirming ? <InlineConfirmRow question="Delete this rule?" dismissOnEscape onConfirm={() => { onCancelDelete(); remove(); }} onCancel={onCancelDelete} /> : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:pl-8">
          <RuleScope id={id} rule={rule} disabled={saving} onChange={save} />
          {origin && <span className="text-xs text-port-text-muted">{origin}</span>}
        </div>
      )}
    </li>
  );
}

const NEW_RULE = { text: '', appliesTo: 'both', tags: [] };

function AddRule({ onAdd }) {
  const id = useId();
  const [draft, setDraft] = useState(NEW_RULE);
  const [add, adding] = useAsyncAction(async (rule) => { await onAdd(rule); setDraft(NEW_RULE); }, { errorMessage: 'Could not add the house rule' });
  const text = draft.text.trim();
  const change = (patch) => setDraft((current) => ({ ...current, ...patch }));
  return (
    <form className="space-y-2 rounded-lg border border-port-border bg-port-card p-3" onSubmit={(event) => { event.preventDefault(); add({ ...draft, text, source: { by: 'owner' } }); }}>
      <label htmlFor={`${id}-text`} className="block text-sm font-semibold text-port-text">New rule</label>
      <LimitedTextarea id={`${id}-text`} autoSize rows={2} limit={RULE_TEXT_MAX} value={draft.text} disabled={adding} className={`${FIELD} w-full`}
        placeholder="One thing every prompt must say" onChange={(event) => change({ text: event.target.value })} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <RuleScope id={id} rule={draft} disabled={adding} onChange={change} />
        <button type="submit" className="port-btn port-btn-primary" disabled={adding || !text || isTextOverLimit(text, RULE_TEXT_MAX)}>Add rule</button>
      </div>
    </form>
  );
}

export default function HouseRulesTab() {
  const { data, error, updateData, refetch } = useSocketResource(() => getProductionRules({ silent: true }), { events: EVENTS });
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();
  const change = (next) => updateData((current) => ({ ...current, rules: next(current.rules) }));
  const save = async (id, patch) => {
    const { rule } = await updateProductionRule(id, patch, { silent: true });
    change((rules) => rules.map((held) => (held.id === id ? { ...held, ...rule } : held)));
  };
  const remove = async (id) => {
    await deleteProductionRule(id, { silent: true });
    change((rules) => rules.filter((held) => held.id !== id));
  };
  const add = async (input) => {
    const { rule } = await createProductionRule(input, { silent: true });
    change((rules) => [...rules.filter((held) => held.id !== rule.id), { ...rule, takes: null }]);
  };
  return (
    <div className="max-w-5xl space-y-8">
      <section aria-labelledby="house-rules" className="space-y-3">
        <div>
          <h2 id="house-rules" className="text-lg font-semibold text-port-text">House rules</h2>
          <p className="mt-1 text-sm text-port-text-muted">
            Lines that every new still and clip of a Music Video or Film shot gets after your own prompt. Read them or switch them off with &ldquo;House rules&rdquo; under the prompt.
            An edit of a picture or clip, a one-take prompt you typed yourself and the pictures on Cast &amp; Sets go out without them.
          </p>
        </div>
        {error && !data && <Banner tone="error" size="sm" role="alert" actions={<button type="button" className="port-btn port-btn-secondary" onClick={refetch}>Retry</button>}>{error.message}</Banner>}
        {!data && !error && <InlineStatus label="Loading house rules" />}
        {data && (
          <>
            {data.suggestions.map((suggestion) => <RuleSuggestion key={suggestion.reason} suggestion={suggestion} onDone={refetch} />)}
            {data.rules.length === 0 ? <p className="text-sm text-port-text-muted">No rules yet.</p> : (
              <ul className="space-y-2" aria-label="House rules">
                {data.rules.map((rule) => (
                  <RuleRow key={rule.id} rule={rule} confirming={isConfirming(rule.id)} onAskDelete={requestDelete} onCancelDelete={cancelDelete} onDelete={remove} onSave={save} />
                ))}
              </ul>
            )}
            <AddRule onAdd={add} />
          </>
        )}
      </section>
      <KeepRates />
    </div>
  );
}
