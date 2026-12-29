/**
 * Film editor Text panel: a title or caption over the selected shot. The words and the timing are shared; they are drawn
 * by a title an AI agent designs as code, or by one of the simple styles. Changes show here and on the Stage at once.
 */
import { useEffect, useRef, useState } from 'react';
import { SHOT_TEXT_DEFAULTS, SHOT_TEXT_LIMITS } from '../../../../../server/lib/film/shotText.js';
import useMounted from '../../../hooks/useMounted.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { cancelFilmTitleDesign, listFilmTitleDesigns } from '../../../services/apiFilm.js';
import { Trash2 } from '../../icons';
import DraftNumber from '../../ui/DraftNumber.jsx';
import FormAlert from '../../ui/FormAlert.jsx';
import FormField from '../../ui/FormField.jsx';
import InlineConfirmRow from '../../ui/InlineConfirmRow.jsx';
import FilmSaveError from '../FilmSaveError.jsx';
import ShotTextPreview from './ShotTextPreview.jsx';
import SimpleTextStyle from './SimpleTextStyle.jsx';
import TitleDesigner from './TitleDesigner.jsx';

const TITLE_EVENTS = ['writers-room:film-title'];
const INPUT = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm pointer-coarse:min-h-11';

/** Mount with a key per shot and version: the words being typed belong to one shot. `stable` is false for a shot without its own note. */
export default function FilmTextPanel({ workId, draftId, shot, picture, finishing, stable, dirty }) {
  const mounted = useMounted();
  const effect = finishing.shots[shot.sceneId]?.textEffect ?? null;
  const lengthSec = shot.endSec - shot.startSec;
  // Null follows what is saved. A blank title stays here only: saving it would remove the text and its designs.
  const [title, setTitle] = useState(null);
  const [second, setSecond] = useState(null);
  const [wanted, setWanted] = useState(effect ? 'simple' : 'design');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState(null);
  const removeBtnRef = useRef(null);
  const { data: designRuns, updateData: updateDesignRuns } = useSocketResource(
    ({ signal }) => listFilmTitleDesigns(workId, { signal, silent: true }),
    { events: TITLE_EVENTS, resourceKey: workId, matchesEvent: (event) => event?.workId === workId, enabled: finishing.available },
  );
  const run = designRuns?.runs?.find((item) => item.draftId === draftId && item.shotId === shot.sceneId);
  const running = run?.status === 'running';
  const text = title ?? effect?.text ?? '';
  const mode = effect?.design ? (effect.design.off ? 'simple' : 'design') : wanted;
  const base = effect ?? { ...SHOT_TEXT_DEFAULTS, position: 'center' };
  const preview = (patch) => finishing.previewShot(shot.sceneId, { textFields: effect ? patch : { ...base, text, ...patch } });
  // Previewed words not saved yet go with the change, in one save.
  const save = (patch) => {
    if (!text.trim()) return;
    if (Object.keys(patch).length) preview(patch);
    finishing.settleShot();
  };
  const settle = useRef(finishing.settleShot);
  settle.current = finishing.settleShot;
  useEffect(() => () => settle.current(), []);

  const choose = (next) => {
    setWanted(next);
    if (effect?.design) save({ design: { ...effect.design, off: next === 'simple' } });
  };

  const versionCount = effect?.design?.versions?.length ?? 0;
  const removeDetails = [
    versionCount > 0 ? `Deletes ${versionCount} saved design ${versionCount === 1 ? 'version' : 'versions'}.` : null,
    running ? 'Cancels the active title design run.' : null,
  ].filter(Boolean).join(' ') || undefined;

  const confirmRemoveText = async () => {
    if (removing) return;
    setRemoveError(null);
    if (running) {
      setRemoving(true);
      try {
        const next = await cancelFilmTitleDesign(workId, draftId, shot.sceneId, { silent: true });
        if (!mounted.current) return;
        updateDesignRuns(next);
        const stillRunning = next?.runs?.some((item) => item.draftId === draftId && item.shotId === shot.sceneId && item.status === 'running');
        if (stillRunning) {
          setRemoveError('The title design is already saving. Try removing the text again in a moment.');
          return;
        }
      } catch (failure) {
        if (mounted.current) setRemoveError(failure?.message || 'Could not cancel the active title design run.');
        return;
      } finally {
        if (mounted.current) setRemoving(false);
      }
    }
    setConfirmRemove(false);
    setTitle(null);
    setWanted('design');
    finishing.settleShot();
    finishing.patchShot(shot.sceneId, { textEffect: undefined });
  };

  if (!finishing.available) return <p className="text-xs text-port-text-muted">Save this draft in Writers Room to add text to its shots.</p>;
  return (
    <section aria-label="Shot text" className="space-y-3">
      <FilmSaveError label="Finishing" error={finishing.error} onRetry={finishing.retry} />
      <ShotTextPreview effect={text.trim() ? { ...base, text } : null} lengthSec={lengthSec} picture={picture} aspect={finishing.frame?.aspect} crop={shot.crop} mirror={shot.mirror} />
      <FormField label={`Title on shot ${shot.sceneId}`}>
        <input className={INPUT} value={text} maxLength={SHOT_TEXT_LIMITS.textMax} onBlur={() => { setTitle(null); finishing.settleShot(); }}
          onChange={(event) => { setTitle(event.target.value); if (event.target.value.trim()) preview({ text: event.target.value }); }} />
      </FormField>
      <FormField label="Second line (optional)">
        <input className={INPUT} value={second ?? effect?.subtitle ?? ''} disabled={!effect} maxLength={SHOT_TEXT_LIMITS.textMax} onBlur={() => { setSecond(null); finishing.settleShot(); }}
          onChange={(event) => { setSecond(event.target.value); preview({ subtitle: event.target.value }); }} />
      </FormField>
      <div className="grid grid-cols-2 gap-2">
        <DraftNumber value={effect?.startSec ?? 0} min={0} max={Math.max(0, lengthSec - SHOT_TEXT_LIMITS.windowMin)} onCommit={(startSec) => preview({ startSec })} onBlur={finishing.settleShot}>
          {(props) => <FormField label="Starts at (s)"><input type="number" step={0.1} disabled={!effect} className={INPUT} {...props} /></FormField>}
        </DraftNumber>
        <DraftNumber blankable value={effect?.endSec ?? null} min={(effect?.startSec ?? 0) + SHOT_TEXT_LIMITS.windowMin} max={lengthSec} onBlur={finishing.settleShot}
          onCommit={(endSec) => preview({ endSec: endSec === undefined || endSec >= lengthSec ? null : endSec })}>
          {(props) => <FormField label="Ends at (s)"><input type="number" step={0.1} disabled={!effect} className={INPUT} placeholder="At the cut" {...props} /></FormField>}
        </DraftNumber>
      </div>
      <div role="group" aria-label="Drawn by" className="flex gap-1.5">
        {[['design', 'Designed by AI'], ['simple', 'Simple style']].map(([id, label]) => (
          <button key={id} type="button" aria-pressed={mode === id} className={`port-studio-btn flex-1 justify-center ${mode === id ? 'port-studio-btn-primary' : ''}`} onClick={() => choose(id)}>{label}</button>
        ))}
      </div>
      {mode === 'design' ? (
        <TitleDesigner workId={workId} draftId={draftId} shotId={shot.sceneId} design={effect?.design ?? null}
          run={run} onRunsChange={updateDesignRuns}
          words={{ text: text.trim(), subtitle: effect?.subtitle ?? '', startSec: effect?.startSec ?? 0, endSec: effect?.endSec ?? null }}
          blocked={!text.trim() ? 'Type the title first.' : !stable || dirty ? 'Save the script first, so the design is made for the shot as it is now.' : null}
          onUse={(active) => save({ design: { ...effect.design, active } })} />
      ) : text.trim() ? <SimpleTextStyle value={base} onChange={preview} onCommit={save} /> : <p className="text-xs text-port-text-muted">Type the title first.</p>}
      {effect && (confirmRemove ? (
        <div className="space-y-2">
          <InlineConfirmRow
            question={`Remove title from shot ${shot.sceneId}?`}
            description={removeDetails}
            confirmText={removing ? 'Removing…' : 'Remove text'}
            confirmDisabled={removing}
            cancelDisabled={removing}
            tone="error"
            dismissOnEscape
            returnFocusRef={removeBtnRef}
            onConfirm={confirmRemoveText}
            onCancel={() => { setConfirmRemove(false); setRemoveError(null); }}
          />
          <FormAlert className="text-xs text-port-error">{removeError}</FormAlert>
        </div>
      ) : (
        <button ref={removeBtnRef} type="button" className="port-studio-btn" onClick={() => { setRemoveError(null); setConfirmRemove(true); }}>
          <Trash2 size={13} aria-hidden="true" />Remove text
        </button>
      ))}
    </section>
  );
}
