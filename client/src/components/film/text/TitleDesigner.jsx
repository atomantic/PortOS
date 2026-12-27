/**
 * Direct an AI agent to design the shot's title: describe it, design it, look at each version, ask for changes.
 * The exact request is one tap away. A design keeps running when this panel or the page closes.
 */
import { useState } from 'react';
import { TITLE_DESIGN_LIMITS } from '../../../../../server/lib/film/title/titleDesign.js';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel.js';
import useMounted from '../../../hooks/useMounted.js';
import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { formatDurationMs } from '../../../lib/formatters.js';
import { cancelFilmTitleDesign, dismissFilmTitleDesign, previewFilmTitleDesign, startFilmTitleDesign } from '../../../services/apiFilm.js';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import { Sparkles } from '../../icons';
import FormAlert from '../../ui/FormAlert.jsx';
import JobProgress from '../../ui/JobProgress.jsx';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';

const AREA = 'w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm';
const STAGES = { designing: 'Designing the title. This takes a few minutes.', checking: 'Checking that every frame draws.', fixing: 'Fixing a problem the check found.' };

/** `words` is `{ text, subtitle, startSec, endSec }`; `blocked` says why a design can't start, if it can't. */
export default function TitleDesigner({ workId, draftId, shotId, words, design, blocked, run, onRunsChange, onUse }) {
  const mounted = useMounted();
  const [brief, setBrief] = useState(design?.brief ?? '');
  const [note, setNote] = useState('');
  const [sent, setSent] = useState(null);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const model = defaultModelSelection(useDefaultModel());
  const running = run?.status === 'running';
  const now = useTimeTick(1000, { enabled: running });
  const started = running ? Date.parse(run.startedAt || '') : Number.NaN;
  const elapsed = Number.isFinite(started) ? formatDurationMs(Math.max(0, now - started)) : null;
  const over = isTextOverLimit(brief, TITLE_DESIGN_LIMITS.briefMax) || isTextOverLimit(note, TITLE_DESIGN_LIMITS.noteMax);
  const stop = blocked || (over ? 'Shorten the text first.' : null);
  const request = (change) => ({ shotId, ...words, brief, note: change, ...Object.fromEntries(Object.entries(model).filter(([, value]) => value)) });
  const attempt = async (work) => {
    setError(null);
    await work().catch((failure) => { if (mounted.current) setError(failure.message); });
  };
  const start = (change) => attempt(async () => {
    setStarting(true);
    try {
      const next = await startFilmTitleDesign(workId, draftId, request(change), { silent: true });
      if (!mounted.current) return;
      onRunsChange(next);
      setNote('');
      setSent(null);
    } finally {
      if (mounted.current) setStarting(false);
    }
  });
  const cancel = () => attempt(async () => {
    setCancelling(true);
    try {
      const next = await cancelFilmTitleDesign(workId, draftId, shotId, { silent: true });
      if (mounted.current) onRunsChange(next);
    } finally {
      if (mounted.current) setCancelling(false);
    }
  });
  const look = () => attempt(async () => {
    const next = await previewFilmTitleDesign(workId, draftId, request(design ? note.trim() : ''), { silent: true });
    if (mounted.current) setSent(next);
  });
  const dismiss = () => attempt(async () => onRunsChange(await dismissFilmTitleDesign(workId, draftId, shotId, { silent: true })));
  const showing = design?.versions.find((version) => version.id === design.active);

  return (
    <div className="space-y-3">
      {running && (
        <JobProgress
          className="text-xs text-port-text"
          label={STAGES[run.stage] ?? STAGES.designing}
          detail={elapsed}
          onCancel={cancel}
          cancelLabel={cancelling ? 'Cancelling…' : 'Cancel'}
          cancelDisabled={cancelling}
          cancelClassName="port-studio-btn"
        />
      )}
      {run?.status === 'failed' && (
        <FormAlert className="flex flex-wrap items-center gap-2 text-xs text-port-error">
          <span className="min-w-0 break-words">{run.message}</span>
          <button type="button" className="port-studio-btn" onClick={dismiss}>Dismiss</button>
        </FormAlert>
      )}
      {design && (
        <div className="space-y-1.5">
          <div role="group" aria-label="Title versions" className="flex flex-wrap gap-1.5">
            {design.versions.map((version, index) => (
              <button key={version.id} type="button" aria-pressed={version.id === design.active} title={version.note || 'First design'}
                className={`port-studio-btn ${version.id === design.active ? 'port-studio-btn-primary' : ''}`} onClick={() => onUse(version.id)}>
                Version {index + 1}
              </button>
            ))}
          </div>
          {showing && <p className="text-xs text-port-text-muted">{[showing.note, showing.model].filter(Boolean).join(' · ')}</p>}
          <label className="block space-y-1 text-xs text-port-text-muted">
            <span>What should change?</span>
            <LimitedTextarea rows={2} className={AREA} value={note} limit={TITLE_DESIGN_LIMITS.noteMax} disabled={running} placeholder="Slower, and let the second line come in after the first"
              onChange={(event) => setNote(event.target.value)} />
          </label>
        </div>
      )}
      <label className="block space-y-1 text-xs text-port-text-muted">
        <span>{design ? 'Direction for a new design' : 'Direction'}</span>
        <LimitedTextarea rows={design ? 2 : 4} className={AREA} value={brief} limit={TITLE_DESIGN_LIMITS.briefMax} disabled={running}
          placeholder="Like the opening of a film: thin serif letters drift into focus over the light, hold, then burn away"
          onChange={(event) => setBrief(event.target.value)} />
      </label>
      <DefaultModelRunsOn />
      <div className="flex flex-wrap items-center gap-2">
        {design && (
          <button type="button" className="port-btn port-btn-primary" disabled={Boolean(stop) || running || starting || !note.trim()} onClick={() => start(note.trim())}>
            <Sparkles size={14} aria-hidden="true" />Change this version
          </button>
        )}
        <button type="button" className={`port-btn ${design ? 'port-btn-secondary' : 'port-btn-primary'}`} disabled={Boolean(stop) || running || starting} onClick={() => start('')}>
          {!design && <Sparkles size={14} aria-hidden="true" />}{design ? 'New design' : 'Design title'}
        </button>
        <button type="button" className="port-studio-btn" disabled={Boolean(stop)} onClick={sent ? () => setSent(null) : look}>{sent ? 'Hide what is sent' : 'See what is sent'}</button>
      </div>
      {!design && !stop && !running && <p className="text-xs text-port-text-muted">The simple style shows until a design is ready.</p>}
      {stop && <p className="text-xs text-port-text-muted">{stop}</p>}
      {error && <FormAlert className="text-xs text-port-error">{error}</FormAlert>}
      {sent && <div className="rounded border border-port-border p-2 text-xs"><SentPromptPanel prompt={note || brief} sentPrompt={sent.prompt} additions={sent.additions} alwaysShowFull initiallyExpanded /></div>}
    </div>
  );
}
