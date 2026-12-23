// Displays command palette results with item, result, summary, onBack, and onDone.

import { useId, useLayoutEffect, useRef } from 'react';
import { copyToClipboard } from '../lib/clipboard.js';

const READ_ACTIONS = new Set([
  'brain_list_recent', 'brain_search', 'calendar_next', 'calendar_today', 'catalog_lookup',
  'code_agent_status', 'daily_log_read', 'feeds_digest', 'goal_list', 'meatspace_summary_today',
  'pm2_status', 'time_now', 'ui_ask', 'weather_now',
]);

export function keepsPaletteResult(id, summary) {
  return READ_ACTIONS.has(id) || summary.length > 120 || /[\r\n]/.test(summary);
}

function resultDetails(id, result) {
  // These tools return usable content separately from the spoken summary.
  switch (id) {
    case 'daily_log_read':
    case 'ui_ask':
      return result.content;
    case 'brain_search':
      return result.hits?.map(({ text }) => text).join('\n\n');
    case 'brain_list_recent':
      return result.items?.map(({ text }) => text).join('\n\n');
    case 'goal_list':
      return result.goals?.map(({ title, progress }) => `${title} · ${progress}%`).join('\n');
    case 'catalog_lookup':
      return result.results?.map(({ name, type, snippet }) => [`${name} · ${type}`, snippet].filter(Boolean).join('\n')).join('\n\n');
    default:
      return '';
  }
}

const BUTTON_CLASS = 'min-h-10 rounded-lg border border-port-border px-3 py-2 text-sm text-white hover:bg-white/10 pointer-coarse:min-h-11';

export default function PaletteActionResult({ item, result, summary, onBack, onDone }) {
  const headingId = useId();
  const contentRef = useRef(null);
  const details = resultDetails(item.id, result);
  const text = details ? `${summary}\n\n${details}` : summary;

  // The previous view unmounts, so move focus into the result before paint.
  useLayoutEffect(() => {
    contentRef.current?.focus();
  }, []);

  return (
    <>
      <h2 id={headingId} className="shrink-0 wrap-anywhere border-b border-port-border px-4 py-3 font-medium text-white">{item.label}</h2>
      <div
        ref={contentRef}
        tabIndex={0}
        role="region"
        aria-labelledby={headingId}
        className="min-h-0 overflow-y-auto px-4 py-3 text-sm whitespace-pre-wrap wrap-anywhere text-gray-200 focus-visible:outline-2 focus-visible:outline-port-accent focus-visible:-outline-offset-2!"
      >
        {text}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-port-border px-4 py-3">
        <button type="button" onClick={() => copyToClipboard(text, 'Result copied')} className={BUTTON_CLASS}>Copy</button>
        <button type="button" onClick={onBack} className={BUTTON_CLASS}>Back <span className="text-gray-400">(Esc)</span></button>
        <button type="button" onClick={onDone} className={BUTTON_CLASS}>Done</button>
      </div>
    </>
  );
}
