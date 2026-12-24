import { Clock, Trash2 } from '../icons';
import useSwapFocus from '../../hooks/useSwapFocus';
import { focusGroup } from '../../lib/a11yKeyboard';
import { actionWords, isRunActive } from '../../lib/worldBuilder.js';
import { saveWorldBeats } from '../../services/apiWorldBuilder.js';
import { NumberField, SceneEditBar } from './SceneParts';
import { useSceneEdit } from './useSceneEdit.js';

const BEAT_VERBS = { walk_to: 'goes to', sit: 'sits', lie: 'lies down', stand: 'stands up', pick_up: 'picks up', place_on: 'puts down', read: 'reads' };
// How fast somebody walks who was given no speed, and the slowest and fastest (server/lib/worldBuilder/sceneBeats.js).
const WALK_MPS = { usual: 1.2, slowest: 0.2, fastest: 4 };

/** One beat in a sentence, with each asset's name and each spot's label (`names` holds a spot as "at <id>"). */
function beatText(beat, names) {
  const who = names.get(beat.actor ?? beat.prop) || beat.actor || beat.prop;
  if (beat.kind === 'use' || beat.kind === 'act') {
    return `${who}: ${actionWords(beat.action)}${beat.repeat > 1 ? `, ${beat.repeat} times` : ''}${beat.reverse ? ', backward' : ''}`;
  }
  const what = beat.prop ? names.get(beat.prop) || beat.prop : '';
  const spot = beat.anchor && (names.get(`at ${beat.anchor}`) || beat.anchor);
  return [who, BEAT_VERBS[beat.kind], what, beat.kind !== 'walk_to' && spot ? `at ${spot}` : spot].filter(Boolean).join(' ');
}

const storedBeats = (scene) => scene?.beats ?? [];
/** The beats as world.json holds them: in its order, without what the scene's plan says about them. */
const beatsOut = (beats) => beats.toSorted((a, b) => a.index - b.index).map(({ index: _index, end: _end, ...beat }) => beat);
/** Whether the unsaved `draft` of what happens differs from what it started from. */
export const beatsEdited = (draft) => draft !== null && JSON.stringify(beatsOut(draft.beats)) !== JSON.stringify(beatsOut(draft.from));

const shown = (seconds) => Number(seconds.toFixed(2));
const lasts = (beat) => shown(beat.end - beat.start);
const startingAt = (beat, start) => ({ ...beat, start, end: start + beat.end - beat.start });
const wayOf = (beat) => (beat.speedMps ?? WALK_MPS.usual) * (beat.end - beat.start);
/** A walk goes the same way slower or faster; everything else has its own time. */
const lasting = (beat, seconds) => ({
  ...beat, end: beat.start + seconds, ...(beat.kind === 'walk_to' ? { speedMps: wayOf(beat) / seconds } : { seconds }),
});

/**
 * What happens in the scene, in order (#25622), and its times to change or parts to remove by hand.
 * `draft` holds the unsaved edits, or null: `{ from, beats }` (useSceneEdit).
 */
export default function WorldSceneBeats({ project, scene, names, updateData, draft, setDraft }) {
  const stored = storedBeats(scene);
  const editing = useSceneEdit({
    project, scene, updateData, draft, setDraft, stored: storedBeats, errorMessage: 'Could not save what happens',
    send: ({ beats }, revision) => saveWorldBeats(project.id, beatsOut(beats), revision, { silent: true }),
  });
  const swapped = useSwapFocus(draft !== null);
  const locked = editing.saving || (project.runs || []).some((run) => run.kind === 'animate' && isRunActive(run));
  if (!draft) {
    return stored.length > 0 && (
      <>
        <ol className="space-y-1 text-sm" aria-label="What happens, in order">{stored.map((beat) => (
          <li key={beat.index} className="grid grid-cols-[1.5rem_6rem_1fr] gap-2">
            <span className="tabular-nums text-port-text-muted">{beat.index + 1}</span>{' '}
            <span className="tabular-nums text-port-text-muted">{beat.start.toFixed(1)}–{beat.end.toFixed(1)} s</span>{' '}
            <span className="min-w-0 break-words">{beatText(beat, names)}</span>
          </li>
        ))}</ol>
        <button ref={swapped} type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={() => setDraft({ from: stored, beats: stored })}>
          <Clock size={12} aria-hidden="true" /> Change times or remove parts
        </button>
      </>
    );
  }

  const edit = (change) => editing.change((current) => ({ ...current, beats: change(current.beats) }));
  const setBeat = (index, change) => edit((beats) => beats.map((beat) => (beat.index === index ? change(beat) : beat)));
  // The numbers a problem names a part by: its place in the list that is sent.
  const places = draft.beats.map((beat) => beat.index).sort((a, b) => a - b);
  return (
    <fieldset ref={swapped} aria-label="Change times or remove parts" disabled={locked} className="min-w-0 space-y-3">
      {draft.beats.length > 0 ? <ol className="space-y-2" aria-label="Times to change">{draft.beats.map((beat) => {
        const text = beatText(beat, names);
        const way = beat.kind === 'walk_to' && wayOf(beat);
        return (
          <li key={beat.index} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 rounded border border-port-border p-2 text-sm sm:grid-cols-[minmax(0,1fr)_auto_auto]">
            <p className="min-w-0 self-center break-words">
              <span className="mr-2 tabular-nums text-port-text-muted">{places.indexOf(beat.index) + 1}</span>{text}
            </p>
            <div className="col-span-2 grid grid-cols-3 items-end gap-2 sm:col-span-1 sm:grid-cols-[6.5rem_6rem_5rem]">
              <NumberField label="Starts at (s)" value={shown(beat.start)} min={0} max={3600} blankable={false}
                onCommit={(start) => setBeat(beat.index, (now) => startingAt(now, start))} />
              <NumberField label="Lasts (s)" value={lasts(beat)} blankable={false}
                min={way ? way / WALK_MPS.fastest : 0.1} max={way ? way / WALK_MPS.slowest : 120}
                onCommit={(seconds) => setBeat(beat.index, (now) => lasting(now, seconds))} />
              {(beat.kind === 'use' || beat.kind === 'act') && (
                <NumberField label="Times" value={beat.repeat ?? 1} min={1} max={200} step={1} integer blankable={false}
                  onCommit={(repeat) => setBeat(beat.index, (now) => ({ ...lasting(now, now.end - now.start), repeat }))} />
              )}
            </div>
            <button type="button" className="port-btn port-btn-secondary col-start-2 row-start-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 sm:col-start-3" aria-label={`Remove ${text}`}
              onClick={(event) => { focusGroup(event.currentTarget.closest('fieldset')); edit((beats) => beats.filter(({ index }) => index !== beat.index)); }}>
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </li>
        );
      })}</ol> : <p className="text-sm text-port-text-muted">Nothing happens in the scene once you save this.</p>}
      <SceneEditBar editing={editing} what="What happens was" locked={locked} dirty={beatsEdited(draft)} undo="Cancel" />
    </fieldset>
  );
}
