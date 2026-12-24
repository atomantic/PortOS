import { shotButtonClass as BUTTON } from '../controlClasses.js';
import { useRef, useState } from 'react';
import { mergeTakeColorMatch } from '../../../lib/musicVideoTakes.js';
import { COLOR_MATCH_LIMITS, colorMatchGroupOf, selectedColorMatchTake, shotSkipsColorMatch } from '../../../../../server/lib/shotColorMatch.js';
import { measureMusicVideoColorMatch, updateMusicVideoTakeColorMatch } from '../../../services/apiMusicVideo.js';

const FIELD = 'min-h-[44px] w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs pointer-fine:sm:min-h-0';

const FIELDS = [
  ['black', 'Black'],
  ['white', 'White'],
  ['gamma', 'Gamma'],
  ['balanceR', 'Red balance'],
  ['balanceB', 'Blue balance'],
  ['saturation', 'Saturation'],
];

/**
 * One shot's color match. The numbers live on the selected take and are not
 * baked into the still or clip. `onApplied` updates local state only; the
 * dedicated route already saved.
 */
export default function ShotColorMatch({ project, scene, onApplied, fieldId }) {
  const id = (name) => (fieldId ? fieldId(name) : `mv-scene-${scene.sceneId}-${name}`);
  const camera = (project?.cameras || []).find((entry) => entry.id === scene?.shotSheet?.cameraId) || null;
  const latest = useRef({ scene, projectId: project?.id });
  latest.current = { scene, projectId: project?.id };
  const take = selectedColorMatchTake(scene);
  const stored = take?.colorMatch || null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Typed numbers and the amount (`strength`), each shown until its save is answered.
  const [drafts, setDrafts] = useState({});
  const sending = useRef({});
  const newestAnswer = useRef('');

  const applyLocal = (answer, resultScene) => {
    // Each answer carries the whole take, so an older one that lands late would bring old numbers back.
    if (answer?.updatedAt < newestAnswer.current) return;
    newestAnswer.current = answer?.updatedAt;
    if (resultScene?.takes && resultScene.sceneId === latest.current.scene.sceneId && project?.id === latest.current.projectId) {
      onApplied?.({ takes: mergeTakeColorMatch(latest.current.scene, resultScene.takes) });
    }
  };

  const send = (patch) => {
    setError('');
    return updateMusicVideoTakeColorMatch(project.id, scene.sceneId, take.takeId, patch, { silent: true })
      .then((result) => applyLocal(result, result?.scene))
      .catch((err) => setError(err.message || 'Could not save the color match'));
  };

  const saveEnabled = (enabled) => {
    if (!project?.id || !take?.takeId) return;
    setBusy(true);
    send({ enabled }).finally(() => setBusy(false));
  };

  const dropDraft = (key) => setDrafts(({ [key]: _dropped, ...rest }) => rest);
  // The tap that leaves a field also presses the next control, so this save switches nothing off. It sends
  // only the edited number: the project's write queue puts it on top of the save before it.
  const saveEdit = (key, value, savedValue, patch) => {
    if (!project?.id || !take?.takeId || sending.current[key] === value) return;
    if (value === savedValue && !(key in sending.current)) { dropDraft(key); return; }
    const shown = drafts[key];
    sending.current[key] = value;
    send(patch).finally(() => {
      if (sending.current[key] === value) delete sending.current[key];
      setDrafts((current) => { const { [key]: now, ...rest } = current; return now === shown ? rest : current; });
    });
  };

  const measure = () => {
    if (!project?.id) return;
    setBusy(true);
    setError('');
    measureMusicVideoColorMatch(project.id, { sceneId: scene.sceneId }, { silent: true })
      .then((result) => {
        setDrafts({});
        applyLocal(result, (result?.scenes || []).find((entry) => entry.sceneId === scene.sceneId));
      })
      .catch((err) => setError(err.message || 'Could not measure this shot'))
      .finally(() => setBusy(false));
  };

  if (shotSkipsColorMatch(scene, camera)) {
    return <p className="text-[11px] text-port-text-muted">This shot is left out of color matching.</p>;
  }
  if (!colorMatchGroupOf(scene, project?.cameras || [])) {
    return <p className="text-[11px] text-port-text-muted">Set a camera, location and time of day to match this shot.</p>;
  }

  const commitField = (key, label) => {
    const raw = drafts[key];
    if (raw == null || !stored?.correction) return;
    const value = Number(raw);
    const [lo, hi] = COLOR_MATCH_LIMITS[key];
    if (!Number.isFinite(value) || value < lo || value > hi) {
      setError(`${label} must be between ${lo} and ${hi}`);
      return;
    }
    setError('');
    saveEdit(key, value, stored.correction[key], { correction: { [key]: value } });
  };

  const storedAmount = Number.isFinite(stored?.strength) ? stored.strength : 1;
  const amount = drafts.strength ?? storedAmount;
  const commitAmount = () => {
    if (drafts.strength != null) saveEdit('strength', amount, storedAmount, { strength: amount });
  };

  return (
    <div className="space-y-2" aria-label="Color match">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-medium">Color match</h4>
        {stored && (
          <label htmlFor={id('color-match-on')} className="inline-flex min-h-[44px] items-center gap-1 text-[11px] pointer-fine:sm:min-h-0">
            <input id={id('color-match-on')} type="checkbox" checked={stored.enabled !== false} disabled={busy}
              onChange={(event) => saveEnabled(event.target.checked)} />
            On
          </label>
        )}
        <button type="button" className={BUTTON} onClick={measure} disabled={busy}>Measure this shot</button>
      </div>
      {stored?.outlier && <p role="status" className="text-[11px] text-port-warning">Past the match range — a re-roll candidate.</p>}
      {stored?.correction && (
        <>
          <p className="text-[11px] text-port-text-muted">Measuring again replaces these numbers. Numbers you edit stay.</p>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={id('color-match-amount')} className="text-[11px] text-port-text-muted">Amount</label>
            <input id={id('color-match-amount')} type="range" min="0" max="1" step="0.05" aria-label="Color match amount"
              className="min-h-[44px] min-w-[8rem] flex-1 pointer-fine:sm:min-h-0"
              value={amount} disabled={busy}
              onChange={(event) => setDrafts((current) => ({ ...current, strength: Number(event.target.value) }))}
              onPointerUp={commitAmount} onKeyUp={commitAmount} onBlur={commitAmount} />
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {FIELDS.map(([key, label]) => (
              <label key={key} htmlFor={id(`color-match-${key}`)} className="block text-[11px] text-port-text-muted">
                {label}
                <input id={id(`color-match-${key}`)} type="number" inputMode="decimal" step="0.001" className={FIELD}
                  min={COLOR_MATCH_LIMITS[key][0]} max={COLOR_MATCH_LIMITS[key][1]} disabled={busy}
                  value={drafts[key] ?? stored.correction[key]}
                  onChange={(event) => setDrafts((current) => ({ ...current, [key]: event.target.value }))}
                  onBlur={() => commitField(key, label)} />
              </label>
            ))}
          </div>
        </>
      )}
      {error && <p role="alert" className="break-words text-[11px] text-port-error">{error}</p>}
    </div>
  );
}
