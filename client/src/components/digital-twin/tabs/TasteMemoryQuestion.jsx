/** An open question of the aesthetic memory. One tap on an answer turns it into a like or something to avoid. */
import { useState } from 'react';
import { CircleHelp } from '../../icons';
import CollapsibleSection from '../../ui/CollapsibleSection';
import useAsyncAction from '../../../hooks/useAsyncAction';
import { KINDS, TasteEntryEditor, TasteEvidence } from './TasteMemoryEntry';

export default function TasteMemoryQuestion({ question, onAnswer, onDismiss }) {
  const [writing, setWriting] = useState(false);
  const [answer, answering] = useAsyncAction(({ kind, text }) => onAnswer({ kind, text }));
  const [dismiss, dismissing] = useAsyncAction(onDismiss);
  const busy = answering || dismissing;
  return (
    <div className="rounded-lg border border-port-border p-4">
      <div className="flex gap-3">
        <CircleHelp size={16} className="mt-0.5 shrink-0 text-port-accent" aria-label="Question" />
        <p className="min-w-0 max-w-2xl break-words text-sm leading-relaxed text-port-text">{question.text}</p>
      </div>
      <div className="mt-3 sm:ml-7">
        {question.answers?.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {question.answers.map((option) => {
              const { Icon, label, tone } = KINDS[option.kind];
              return (
                <button key={option.text} type="button" disabled={busy} onClick={() => answer(option)}
                  className="flex min-h-[44px] max-w-full items-start gap-2 rounded border border-port-border px-3 py-2.5 text-left text-sm text-port-text hover:border-port-accent disabled:opacity-50">
                  <Icon size={14} className={`mt-0.5 shrink-0 ${tone}`} aria-label={label} /> <span className="min-w-0 break-words">{option.text}</span>
                </button>
              );
            })}
          </div>
        )}
        {writing ? (
          <TasteEntryEditor autoFocus entry={{ kind: 'like', domain: question.domain, text: '' }} onSave={onAnswer} onCancel={() => setWriting(false)} />
        ) : (
          <div className="flex flex-wrap gap-x-5">
            <button type="button" className="min-h-[44px] text-sm text-port-accent hover:underline" onClick={() => setWriting(true)} disabled={busy}>
              {question.answers?.length ? 'Something else' : 'Answer'}
            </button>
            <button type="button" className="min-h-[44px] text-sm text-port-text-muted hover:text-port-text" onClick={dismiss} disabled={busy}>Do not ask again</button>
          </div>
        )}
        {question.evidence?.length > 0 && (
          <CollapsibleSection size="bar" label="Why PortOS asks">
            <TasteEvidence evidence={question.evidence} />
          </CollapsibleSection>
        )}
      </div>
    </div>
  );
}
