/**
 * An open question of the aesthetic memory. One tap on an answer turns it into a like or something to avoid.
 * A question about an entry can also keep that entry, change it or remove it.
 */
import { useState } from 'react';
import { CircleHelp } from '../../icons';
import CollapsibleSection from '../../ui/CollapsibleSection';
import useAsyncAction from '../../../hooks/useAsyncAction';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { KINDS, TasteEntryEditor, TasteEvidence } from './TasteMemoryEntry';

const TEXT_BUTTON = 'min-h-[44px] text-sm disabled:opacity-50';

export default function TasteMemoryQuestion({ question, about, onTextChanged, onAnswer, onDismiss, onRemoveAbout }) {
  const [writing, setWriting] = useState(false);
  const writeRef = useSwapFocus(writing);
  const [answer, answering] = useAsyncAction(({ kind, text }) => onAnswer({ kind, text }));
  const [dismiss, dismissing] = useAsyncAction(onDismiss);
  const [removeAbout, removing] = useAsyncAction(onRemoveAbout);
  const busy = answering || dismissing || removing;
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
          <TasteEntryEditor autoFocus entry={about || { kind: 'like', domain: question.domain, text: '' }} textId={question.id} onTextChanged={onTextChanged} onSave={onAnswer} onCancel={() => setWriting(false)} />
        ) : (
          <div className="flex flex-wrap gap-x-5">
            {about && <button type="button" className={`${TEXT_BUTTON} text-port-accent hover:underline`} onClick={dismiss} disabled={busy}>Keep it as it is</button>}
            <button ref={writeRef} type="button" className={`${TEXT_BUTTON} text-port-accent hover:underline`} onClick={() => setWriting(true)} disabled={busy}>
              {about ? 'Change it' : question.answers?.length ? 'Something else' : 'Answer'}
            </button>
            {about
              ? <button type="button" className={`${TEXT_BUTTON} text-port-text-muted hover:text-port-error`} onClick={removeAbout} disabled={busy}>Remove it</button>
              : <button type="button" className={`${TEXT_BUTTON} text-port-text-muted hover:text-port-text`} onClick={dismiss} disabled={busy}>Do not ask again</button>}
          </div>
        )}
        {(question.why || question.evidence?.length > 0) && (
          <CollapsibleSection size="bar" label="Why PortOS asks">
            {question.why && <p className="text-sm text-port-text-muted">{question.why}</p>}
            {question.evidence?.length > 0 && <TasteEvidence evidence={question.evidence} />}
          </CollapsibleSection>
        )}
      </div>
    </div>
  );
}
