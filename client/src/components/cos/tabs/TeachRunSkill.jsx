import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { draftSkillFromRun, enableRunSkill, previewRunSkill } from '../../../services/apiSkills.js';

const EXAMPLE_LIMIT = 2000;

const BUTTON = 'rounded border border-port-border px-3 py-2 text-sm text-port-accent hover:bg-port-border/40 disabled:opacity-50';
const FIELD = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm';
const SILENT = { silent: true };

function DraftChecks({ result, preview = false }) {
  return (
    <div aria-live="polite" className="space-y-1 text-sm">
      {preview && <ul className="space-y-1">
        {[
          ['Positive example', result.positive, true],
          ['Negative example', result.negative, false],
          ['Different app', result.unrelatedApp, false],
        ].map(([label, check, expected]) => (
          <li key={label} className={check.matches === expected ? 'text-port-success' : 'text-port-warning'}>
            {label} · {check.matches ? 'Match' : 'No match'} · {check.reason}{check.matchedTerms.length ? ` (${check.matchedTerms.join(', ')})` : ''}
          </li>
        ))}
      </ul>}
      {result.findings.map(({ category, reason }, index) => (
        <p key={`${category}-${index}`} className="text-port-error">{reason}</p>
      ))}
      {result.warnings.map(({ code, message }) => <p key={code} className="text-port-warning">{message}</p>)}
      {result.hasSensitiveText && <p className="text-port-error">Remove credential-like values and private identifiers.</p>}
      {result.hasProcedure === false && <p className="text-port-warning">Add the reusable procedure before enabling.</p>}
    </div>
  );
}

export default function TeachRunSkill({ runId, appId, transcript }) {
  const id = useId();
  const transcriptInput = useRef(null);
  const [excerpts, setExcerpts] = useState([]);
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(null);
  const [saved, setSaved] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const perform = async (action, onSuccess) => {
    setError(null);
    setBusy(true);
    try {
      onSuccess(await action());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const addSelection = () => {
    const { value, selectionStart, selectionEnd } = transcriptInput.current;
    const selected = value.slice(selectionStart, selectionEnd).trim();
    if (!selected || selected.length > 2000) {
      setError('Select up to 2,000 characters from the transcript.');
      return;
    }
    setError(null);
    setExcerpts((current) => current.includes(selected) ? current : [...current, selected]);
  };

  const [correctionText, setCorrectionText] = useState('');
  const correctionOverLimit = isTextOverLimit(correctionText, EXAMPLE_LIMIT);
  const exampleOverLimit = [draft?.positiveExample, draft?.negativeExample].some(text => isTextOverLimit(text, EXAMPLE_LIMIT));
  const create = (event) => {
    event.preventDefault();
    if (correctionOverLimit) return;
    const { name, trigger, correction } = Object.fromEntries(new FormData(event.currentTarget));
    perform(() => draftSkillFromRun({ runId, name, trigger, excerpts, correction }, SILENT), (result) => {
      setDraft(result);
      setExcerpts([]);
    });
  };

  const edit = (event) => {
    setDraft({ ...draft, [event.target.name]: event.target.value });
    setPreview(null);
  };

  const review = (event) => {
    event.preventDefault();
    if (exampleOverLimit) return;
    const { content, positiveExample, negativeExample } = draft;
    const body = { runId, content, positiveExample, negativeExample };
    if (event.nativeEvent.submitter?.value === 'enable' && preview?.canEnable) {
      perform(() => enableRunSkill(body, SILENT), setSaved);
    } else {
      setPreview(null);
      perform(() => previewRunSkill(body, SILENT), setPreview);
    }
  };

  if (saved) return (
    <p role="status" className="mt-2 text-sm text-port-success">
      Enabled {saved.skill.name} for {appId}. Use History in <Link className="underline" to="/prompts/agent-skills">Agent Skills</Link> to roll back this version.
    </p>
  );

  return (
    <div className="mt-2 space-y-2 rounded border border-port-border p-3 [overflow-wrap:anywhere]">
      <p className="text-sm text-port-text-muted">App scope · {appId}</p>
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      {draft ? (
        <form onSubmit={review}>
          <fieldset disabled={busy} className="min-w-0 space-y-2">
            {(draft.referenceExcerpts.length > 0 || draft.omittedExcerpts > 0) && (
              <details className="text-sm">
                <summary className="cursor-pointer text-port-accent">Selected transcript references</summary>
                {draft.referenceExcerpts.map((excerpt, index) => <pre key={index} className="mt-1 whitespace-pre-wrap break-words">{excerpt}</pre>)}
                {draft.omittedExcerpts > 0 && <p className="text-port-warning">{draft.omittedExcerpts} excerpt(s) omitted because they contained only tool output or unsafe instructions.</p>}
              </details>
            )}
            <label className="block text-sm" htmlFor={`${id}-content`}>SKILL.md</label>
            <textarea className={`${FIELD} font-mono`} id={`${id}-content`} name="content" value={draft.content} onChange={edit} rows={10} required />
            <label className="block text-sm" htmlFor={`${id}-positive`}>Task that should match</label>
            <LimitedTextarea className={FIELD} id={`${id}-positive`} name="positiveExample" value={draft.positiveExample} onChange={edit} rows={2} limit={EXAMPLE_LIMIT} required />
            <label className="block text-sm" htmlFor={`${id}-negative`}>Task that should stay outside this skill</label>
            <LimitedTextarea className={FIELD} id={`${id}-negative`} name="negativeExample" value={draft.negativeExample} onChange={edit} rows={2} limit={EXAMPLE_LIMIT} required />
            <DraftChecks result={preview || draft} preview={Boolean(preview)} />
            <div className="flex flex-wrap gap-2">
              <button className={BUTTON} type="submit" disabled={exampleOverLimit}>Preview applicability</button>
              <button className={BUTTON} type="submit" value="enable" disabled={!preview?.canEnable || exampleOverLimit}>Save &amp; enable</button>
            </div>
          </fieldset>
        </form>
      ) : (
        <form onSubmit={create}>
          <fieldset disabled={busy} className="min-w-0 space-y-2">
            {transcript.output.length > 0 && (
              <>
                <label className="block text-sm" htmlFor={`${id}-transcript`}>Select a passage to reference while writing the skill</label>
                <textarea id={`${id}-transcript`} className={`${FIELD} font-mono`} ref={transcriptInput} readOnly rows={6}
                  value={transcript.output.map(({ line }) => line).join('\n')} />
                <button className={BUTTON} type="button" onClick={addSelection} disabled={excerpts.length >= 5}>Add selected excerpt</button>
              </>
            )}
            {transcript.loadingOutput && <p className="text-sm text-port-text-muted">Loading transcript…</p>}
            {transcript.outputError && <button className={BUTTON} type="button" onClick={transcript.reloadOutput}>Retry transcript</button>}
            {excerpts.length > 0 && <ul className="space-y-1 text-sm">
              {excerpts.map((excerpt, index) => <li key={excerpt} className="flex items-start gap-2">
                <span className="min-w-0 flex-1 line-clamp-2">{excerpt}</span>
                <button className={BUTTON} type="button" aria-label={`Remove excerpt ${index + 1}`}
                  onClick={() => setExcerpts((items) => items.filter((item) => item !== excerpt))}>Remove</button>
              </li>)}
            </ul>}
            <label className="block text-sm" htmlFor={`${id}-name`}>Skill name</label>
            <input className={FIELD} id={`${id}-name`} name="name" pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" maxLength={64} required />
            <label className="block text-sm" htmlFor={`${id}-trigger`}>Task trigger phrase</label>
            <input className={FIELD} id={`${id}-trigger`} name="trigger" maxLength={120} required />
            <label className="block text-sm" htmlFor={`${id}-correction`}>Correction or reusable note {excerpts.length > 0 ? '(optional)' : ''}</label>
            <LimitedTextarea className={FIELD} id={`${id}-correction`} name="correction" value={correctionText} onChange={event => setCorrectionText(event.target.value)} limit={EXAMPLE_LIMIT} rows={3} required={excerpts.length === 0} />
            <button className={BUTTON} type="submit" disabled={correctionOverLimit}>Create draft</button>
          </fieldset>
        </form>
      )}
    </div>
  );
}
