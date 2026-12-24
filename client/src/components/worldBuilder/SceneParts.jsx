import { Link } from '../../lib/router/index.js';
import { Save, Square } from '../icons';
import DraftNumber from '../ui/DraftNumber.jsx';
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import useAsyncAction from '../../hooks/useAsyncAction';
import { SCENE_RUN_KINDS, isRunActive, runRoleProblem, sceneRunBlocker, worldProjectPath } from '../../lib/worldBuilder.js';
import { cancelWorldRun, startWorldRun } from '../../services/apiWorldBuilder.js';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import RoleProblem from './RoleProblem';
import { sampleText } from './reviewSample.js';

const BRIEF_LIMIT = 2000;
const JOBS = {
  assemble: { doing: 'Arranging the scene', done: 'Arranged' },
  animate: { doing: 'Animating the scene', done: 'Animated' },
  direct: { doing: 'Setting camera and light', done: 'Set' },
  film: { doing: 'Making the film' },
};

/** The run at work on the scene, if any. */
export const activeSceneRun = (project) => (project.runs || []).find((run) => SCENE_RUN_KINDS.has(run.kind) && isRunActive(run));
/** Why nothing else can start on the scene while `run` works. */
export const waitText = (run) => `${JOBS[run.kind].doing} now. You can start this when it is done.`;

export function SceneSection({ id, title, children }) {
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-3 rounded border border-port-border p-3">
      <h2 id={id} className="text-sm font-semibold text-port-text">{title}</h2>
      {children}
    </section>
  );
}

export function NumberField({ label, value, onCommit, min, max, step = 0.1, integer, blankable = true, placeholder }) {
  return (
    <DraftNumber value={value} min={min} max={max} integer={integer} blankable={blankable} onCommit={onCommit}>
      {(field) => (
        <FormField label={label} labelClassName={labelCls}>
          <input type="number" step={step} placeholder={placeholder} className={inputCls} {...field} />
        </FormField>
      )}
    </DraftNumber>
  );
}

/** Save or undo an edit made by hand (`editing`, useSceneEdit), and what keeps it from being saved. `what` begins the sentence about a newer version: "The shots were". */
export function SceneEditBar({ editing: { open, findings, conflict, save, keep, discard }, what, locked, dirty = open, tone = 'secondary', undo = 'Undo changes' }) {
  return (
    <>
      {findings.length > 0 && (
        <div role="status">
          <p className="text-sm text-port-error">Not saved yet. Fix this first:</p>
          <ul className="space-y-0.5 text-sm" aria-label="Problems">
            {findings.map((f) => <li key={`${f.code}-${f.target}`} className={f.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>{f.message}</li>)}
          </ul>
        </div>
      )}
      {conflict && (
        <div role="alert" className="space-y-2 rounded border border-port-warning p-2 text-sm">
          <p className="text-port-warning">{what} changed somewhere else while you were editing. Your changes are not saved yet.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={keep}>Keep my changes</button>
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={discard}>Use the newer version</button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={`port-btn port-btn-${tone}`} disabled={locked || !dirty || conflict} onClick={() => save()}>
          <Save size={14} aria-hidden="true" /> Save
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={locked || !open} onClick={discard}>{undo}</button>
      </div>
    </>
  );
}

const lastRun = (project, kind) => (project.runs || []).findLast((run) => run.kind === kind);
const suggestion = (f) => [`${f.target[0].toUpperCase()}${f.target.slice(1)}:`, f.summary, f.suggestedFix].filter(Boolean).join(' ');

/** How the last scene run of `kind` went: what was asked, and what its check suggests. */
export function SceneRunStatus({ project, kind }) {
  const run = lastRun(project, kind);
  if (!run) return null;
  const { doing, done } = JOBS[kind];
  const findings = (run.status === 'complete' && run.findings) || [];
  const said = isRunActive(run) ? `${doing} now. You can leave this page.`
    : run.status === 'failed' ? `${doing} failed: ${run.error}`
      : run.status === 'canceled' ? `${doing} was stopped.`
        : `${done}. The check${sampleText(run.coverage)} ${findings.length ? 'suggests:' : 'found nothing to fix.'}`;
  return (
    <div role="status" className="space-y-1 break-words text-xs text-port-text-muted">
      {run.brief && <p>You asked: {run.brief}</p>}
      <p className={run.status === 'failed' ? 'text-port-error' : ''}>
        {said}{' '}
        <Link to={worldProjectPath(project.id, 'runs')} className="text-port-accent hover:underline">See activity</Link>
      </p>
      {findings.length > 0 && <ul className="list-disc space-y-1 pl-4" aria-label="Suggestions">{findings.map((f, i) => <li key={`${run.id}-${i}`}>{suggestion(f)}</li>)}</ul>}
    </div>
  );
}

/**
 * Starts a scene run of `kind` from the person's own words and says how the last one went. One scene
 * run works at a time. `optional` runs can start without words; `hold` is the page's own reason to wait.
 */
export function SceneAsk({ project, scene, kind, label, example, button, icon: Icon, tone = 'secondary', optional = false, hold = null, brief, setBrief, onSaved }) {
  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not do that' });
  const active = activeSceneRun(project);
  const roleProblem = runRoleProblem(project, kind);
  const wait = active ? active.kind !== kind && waitText(active) : sceneRunBlocker(project, scene) || hold;
  const words = brief.trim();
  const last = lastRun(project, kind);
  // What the last run left to go on with: its check's suggestions, or the words of one that did not finish.
  const [offer, offered] = last?.status === 'complete' ? ['Use the suggestions', (last.findings || []).map(suggestion).join('\n')]
    : last && !isRunActive(last) ? ['Use the same words again', last.brief] : [];
  const start = async () => {
    const next = await startWorldRun(project.id, { kind, ...(words ? { brief: words } : {}) }, { silent: true });
    setBrief('');
    return next;
  };
  return (
    <div className="space-y-2">
      <FormField label={label} labelClassName="mb-1 block text-xs text-port-text-muted">
        <LimitedTextarea autoSize value={brief} limit={BRIEF_LIMIT} rows={2} placeholder={`For example: ${example}`} onChange={(event) => setBrief(event.target.value)}
          className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
      </FormField>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={`port-btn port-btn-${tone}`}
          disabled={busy || Boolean(active || wait || roleProblem) || scene?.dataValid !== true || (!words && !optional) || isTextOverLimit(brief, BRIEF_LIMIT)}
          onClick={() => act(start)}>
          <Icon size={14} aria-hidden="true" /> {button}
        </button>
        {active?.kind === kind && (
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => act(() => cancelWorldRun(project.id, active.id, { silent: true }))}>
            <Square size={12} aria-hidden="true" /> Stop
          </button>
        )}
        {offered && !brief.includes(offered) && (
          <button type="button" className="port-btn port-btn-secondary" onClick={() => setBrief([words, offered].filter(Boolean).join('\n'))}>{offer}</button>
        )}
      </div>
      {wait && <p className="text-xs text-port-text-muted">{wait}</p>}
      <RoleProblem projectId={project.id} reason={roleProblem} />
      <SceneRunStatus project={project} kind={kind} />
    </div>
  );
}
