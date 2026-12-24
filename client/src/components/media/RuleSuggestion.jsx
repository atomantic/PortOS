import { useId, useState } from 'react';
import { RULE_TEXT_MAX } from '../../../../server/lib/productionRules/houseRules.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { plural } from '../../lib/formatters';
import { createProductionRule, dismissRuleSuggestion } from '../../services/apiProductionRules';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';

/** A house rule that the reasons on rejected takes suggest: add it, change its words first, or dismiss it for good. `onDone` reads the list again. */
export default function RuleSuggestion({ suggestion: { reason, label, takes, projects, rule }, onDone }) {
  const id = useId();
  const [text, setText] = useState(null);
  const editRef = useSwapFocus(text !== null);
  const [run, busy] = useAsyncAction(async (action) => { await action(); onDone(); }, { errorMessage: 'Could not save the house rule' });
  const words = (text ?? rule.text).trim();
  const add = () => run(() => createProductionRule({ ...rule, text: words, source: { by: 'suggestion', reason } }, { silent: true }));
  return (
    <section aria-label={`Suggested house rule: ${label}`} className="w-full space-y-2 rounded border border-port-accent/40 bg-port-accent/5 p-2 text-xs">
      <p>
        You turned down {plural(takes, 'take')} in {plural(projects, 'project')} for <strong className="font-semibold">{label}</strong>. Make it a house rule?
      </p>
      {text === null ? <p className="text-port-text-muted">&ldquo;{rule.text}&rdquo;</p> : (
        <div>
          <label htmlFor={id} className="sr-only">House rule</label>
          <LimitedTextarea ref={editRef} id={id} autoSize rows={2} limit={RULE_TEXT_MAX} value={text} disabled={busy} onChange={(event) => setText(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-base sm:text-xs" />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-tint" disabled={busy || !words || isTextOverLimit(words, RULE_TEXT_MAX)} onClick={add}>Add</button>
        {text === null && <button ref={editRef} type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setText(rule.text)}>Edit</button>}
        <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => run(() => dismissRuleSuggestion(reason, { silent: true }))}>Dismiss</button>
      </div>
    </section>
  );
}
