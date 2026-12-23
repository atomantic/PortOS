import { useId, useMemo, useRef, useState } from 'react';
import useKeyCapture from '../../../hooks/useKeyCapture.js';
import useMediaQuery from '../../../hooks/useMediaQuery.js';
import { noPointerFocusSurfaceProps } from '../../../lib/a11yKeyboard.js';
import { formatTimecode } from '../../../lib/formatters.js';
import Modal from '../../ui/Modal.jsx';
import { SECONDARY_BUTTON } from './sceneCardProps.js';
import TakeComparePane from './TakeComparePane.jsx';
import useTakeCompareTransport from './useTakeCompareTransport.js';
import useTakePrompts from '../hooks/useTakePrompts.js';
import TakeRepairPanel from '../../media/TakeRepairPanel.jsx';
import useTakeRepairPin from '../../../hooks/useTakeRepairPin.js';
import { resolveTakeRepairPin, takeRepairNeighbors } from '../../../../../server/lib/film/takeRepair/takeRepairPin.js';
import { authoredShotPrompt, musicVideoShotModelInput, shotCameraLine } from '../../../../../server/lib/musicVideo/musicVideoShotPrompt.js';
import { musicVideoClipConditioningReferences } from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';
import { slotTakeNote } from '../../../../../server/lib/musicVideo/musicVideoTakeNote.js';
import { shotActionContractProblem } from '../../../../../server/lib/musicVideo/musicVideoActionContract.js';

const SELECT_CLASS = 'min-h-11 w-full min-w-0 rounded border border-port-border bg-port-bg px-2 text-sm';

function newestFirst(a, b) {
  return (b.createdAt || '').localeCompare(a.createdAt || '');
}

// What a clip take recorded about its own request (#25126). A field it never recorded stays null (unknown).
// The whole request is null while its prompt is unread (#25799): pinning it then would save the prompt as never recorded.
function takeRequest(take) {
  if (take.promptOmitted) return null;
  const sheets = take.castInputs?.sheets;
  return {
    prompt: typeof take.prompt === 'string' ? take.prompt : null,
    model: take.modelId ?? null,
    references: Array.isArray(sheets) ? sheets.map((sheet) => ({ id: sheet.imageId, role: 'character' })) : null,
  };
}

// The request this shot's next clip render would send, from the same composer the render uses.
function nextRequest(project, scene) {
  // As on the shot card: a saved action contract that outgrew its shot composes without the project.
  const contract = scene?.direction?.actionContract;
  const composer = contract != null && shotActionContractProblem(contract, scene) ? null : project;
  const input = musicVideoShotModelInput(composer, scene, {
    authored: authoredShotPrompt(scene), backend: project?.videoSettings?.backend ?? null, takeNote: slotTakeNote(scene, 'clip'),
  });
  return {
    prompt: input.prompt,
    promptAdditions: input.promptAdditions.map((addition) => addition.label),
    references: musicVideoClipConditioningReferences(project, scene).map((ref) => ({ id: ref.imageId, role: ref.role ?? null })),
    model: project?.videoSettings?.modelId ?? null,
    camera: shotCameraLine(project, scene) || null,
  };
}

// A neighbor shot's active clip, so its frames play in the handles around this cut.
function activeClip(scene) {
  if (!scene?.videoHistoryId) return null;
  return scene.takes?.find((take) => take.kind === 'video' && take.assetId === scene.videoHistoryId) ?? { assetId: scene.videoHistoryId };
}

export default function SceneTakeCompareModal({ project = null, scene, videoTakes, songUrl, preMusic, aspect, onClose, onSelect, busy }) {
  const heading = useId();
  const transportRef = useRef(null);
  const panesRef = useRef(null);
  const desktop = useMediaQuery('(min-width: 48rem)');
  const [mode, setMode] = useState(null);
  const [focus, setFocus] = useState('A');
  const [picks, setPicks] = useState({});
  const matched = (mode ?? (desktop ? 'side' : 'matched')) === 'matched';

  // New takes arrive at the end of the stored list. Reverse first so takes without
  // dates (or with the same timestamp) still favor the latest appended challenger.
  const ordered = useMemo(() => videoTakes.slice().reverse().sort(newestFirst), [videoTakes]);
  const find = (id) => ordered.find((take) => take.assetId === id);
  const pinnedB = find(picks.B);
  const a = find(picks.A) || ordered.find((take) => take.assetId !== pinnedB?.assetId && take.assetId === scene.videoHistoryId)
    || ordered.find((take) => take.assetId !== pinnedB?.assetId);
  const b = pinnedB || ordered.find((take) => take.assetId !== a?.assetId);
  const pair = { A: a, B: b };

  // The repair pin (#25126): independent of the active take, approval and recency.
  const takePrompts = useTakePrompts(project?.id, scene.sceneId, videoTakes);
  const repair = useTakeRepairPin({ domain: 'musicVideo', ownerId: project?.id ?? null, shotId: scene.sceneId });
  const repairTake = (take) => (take ? {
    kind: 'clip', id: take.assetId, takeId: take.takeId ?? null,
    label: take.originalName || `Take ${videoTakes.indexOf(take) + 1}`, request: takeRequest(takePrompts.resolve(take)), version: project?.updatedAt ?? null,
  } : null);
  const proposed = useMemo(() => (project ? nextRequest(project, scene) : null), [project, scene]);
  const pinnedId = repair.pin?.media.id;
  const candidate = repairTake([b, a].find((take) => take && take.assetId !== pinnedId));
  const { previous, next } = takeRepairNeighbors(project?.scenes, scene.sceneId);
  const keepButton = (take) => {
    if (!project || repair.status !== 'ready') return null;
    if (take.assetId === pinnedId) return <span className="text-xs font-medium text-port-accent">Repair baseline</span>;
    const pinTake = repairTake(take);
    return <button type="button" className={SECONDARY_BUTTON} disabled={repair.busy || !pinTake.request} onClick={() => repair.keep(pinTake, pinTake)}>Keep from this take</button>;
  };

  const cutStart = Number.isFinite(scene.startSec) ? scene.startSec : 0;
  const cutEnd = Number.isFinite(scene.endSec) ? scene.endSec : cutStart;
  const transport = useTakeCompareTransport(cutStart, cutEnd);
  const ready = transport.ready;
  const focusTake = (slot) => {
    if (matched && slot !== focus && panesRef.current?.contains(document.activeElement)) transportRef.current?.focus();
    setFocus(slot);
  };
  const pick = (slot, assetId) => {
    const other = slot === 'A' ? 'B' : 'A';
    setPicks({ [slot]: assetId, [other]: assetId === pair[other]?.assetId ? pair[slot].assetId : pair[other]?.assetId });
    setFocus(slot);
  };
  useKeyCapture({
    enabledInDialog: true,
    onKeyDown: (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !transportRef.current?.contains(event.target)) return false;
      switch (event.key.toLowerCase()) {
        case ' ': case 'spacebar':
          if (ready && !event.repeat) transport.toggle();
          return true;
        case 'arrowleft': case 'arrowright':
          if (ready) transport.step(event.key === 'ArrowLeft' ? -1 : 1);
          return true;
        case 'a': case '1': focusTake('A'); return true;
        case 'b': case '2': focusTake('B'); return true;
        default: return false;
      }
    },
  });

  const cutLabel = cutEnd > cutStart ? `Cut ${formatTimecode(cutStart)}–${formatTimecode(cutEnd)}` : 'Shot window unavailable';
  let audioStatus = transport.error;
  if (!audioStatus && !ready) {
    if (preMusic) audioStatus = 'This shot plays before the song starts.';
    else if (!songUrl) audioStatus = 'Attach a song to audition this cut.';
    else if (cutEnd <= cutStart) audioStatus = 'Set a shot window to audition this cut.';
    else if (transport.duration == null) audioStatus = 'Loading song…';
    else audioStatus = 'This shot starts beyond the end of the song.';
  }

  return (
    <Modal open onClose={onClose} size="3xl" zIndexClassName="z-[60]" ariaLabelledBy={heading}
      initialFocusRef={transportRef} panelClassName="port-opaque-surface rounded-xl border border-port-border bg-port-card shadow-xl">
      <div ref={transportRef} tabIndex={-1} {...noPointerFocusSurfaceProps} className="space-y-3 p-3 outline-none sm:p-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id={heading} className="text-lg font-semibold">Compare takes</h2>
            <p className="text-sm text-port-text-muted">{cutLabel}</p>
          </div>
          <button type="button" className={SECONDARY_BUTTON} onClick={onClose}>Close</button>
        </header>

        <audio ref={transport.audioRef} src={songUrl || undefined} preload="metadata" aria-label="Audition song" {...transport.audioProps} />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={SECONDARY_BUTTON} disabled={!ready} onClick={transport.toggle}>{transport.playing ? 'Pause' : 'Play'}</button>
          <button type="button" className={SECONDARY_BUTTON} disabled={!ready || transport.playing}
            aria-label="Previous frame" onClick={() => transport.step(-1)}>−1 frame</button>
          <button type="button" className={SECONDARY_BUTTON} disabled={!ready || transport.playing}
            aria-label="Next frame" onClick={() => transport.step(1)}>+1 frame</button>
          <button type="button" className={SECONDARY_BUTTON} disabled={!ready} onClick={() => transport.seek(cutStart)}>Go to cut</button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <label className="flex min-w-48 flex-1 items-center gap-2">
            <span className="shrink-0">Song time</span>
            <input type="range" min={transport.start} max={transport.end} step="any" disabled={!ready}
              value={ready ? Math.max(transport.start, Math.min(transport.end, transport.time)) : 0}
              onChange={(event) => transport.seek(event.currentTarget.valueAsNumber)} className="h-8 min-w-0 flex-1" />
            <span className="tabular-nums text-port-text-muted">{formatTimecode(transport.time)}</span>
          </label>
          <label className="flex items-center gap-2">
            <span className="shrink-0">Handles</span>
            <select className={SELECT_CLASS} value={transport.handles} onChange={(event) => transport.setHandles(Number(event.currentTarget.value))}>
              <option value={0}>Off</option>
              <option value={0.75}>0.75 s</option>
              <option value={1.5}>1.5 s</option>
            </select>
          </label>
        </div>
        {audioStatus && <p role="status" className="text-sm text-port-warning">{audioStatus}</p>}

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" aria-pressed={matched} className={SECONDARY_BUTTON} onClick={() => setMode('matched')}>A/B toggle</button>
          <button type="button" aria-pressed={!matched} className={SECONDARY_BUTTON} onClick={() => setMode('side')}>Side by side</button>
          <div role="group" aria-label="Focus take" className="flex gap-1">
            {Object.keys(pair).map((slot) => (
              <button key={slot} type="button" aria-pressed={focus === slot} className={SECONDARY_BUTTON} onClick={() => focusTake(slot)}>{slot}</button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(pair).map(([slot, take]) => (
            <label key={slot} className="min-w-0 space-y-1 text-sm">
              <span>Take {slot}</span>
              <select className={SELECT_CLASS} value={take?.assetId || ''} onChange={(event) => pick(slot, event.currentTarget.value)}>
                {ordered.map((option) => (
                  <option key={option.assetId} value={option.assetId}>
                    {option.assetId === scene.videoHistoryId ? 'Active take · ' : ''}
                    {option.originalName || `Take ${videoTakes.indexOf(option) + 1}`}{option.provider ? ` · ${option.provider}` : ''}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <div ref={panesRef} className={`grid gap-2 ${matched ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {Object.entries(pair).map(([slot, take]) => take && (
            <TakeComparePane key={`${slot}:${take.assetId}`} label={slot} scene={scene} take={take} aspect={aspect}
              audioRef={transport.audioRef} time={transport.time} hidden={matched && slot !== focus}
              matched={matched} focused={slot === focus} busy={busy} onSelect={onSelect} extraActions={keepButton(take)} />
          ))}
        </div>
        {transport.handles > 0 && (previous || next) && (
          <section aria-label="Adjacent cuts" className="grid grid-cols-2 gap-2">
            {[['Previous cut', previous], ['Next cut', next]].map(([label, neighbor]) => {
              const clip = activeClip(neighbor);
              return clip ? (
                <TakeComparePane key={label} label={label} scene={neighbor} take={clip} aspect={aspect}
                  audioRef={transport.audioRef} time={transport.time} hidden={false} matched={false} focused={false} busy={busy} />
              ) : <p key={label} className="text-sm text-port-text-muted">{neighbor ? `${label}: no clip yet` : `${label}: sequence boundary`}</p>;
            })}
          </section>
        )}
        {takePrompts.failed && [a, b].some((take) => takePrompts.resolve(take)?.promptOmitted) && (
          <p role="alert" className="text-sm text-port-warning">
            Could not read the prompt of a take this shot does not use, so it cannot become the repair baseline yet. <button type="button" className="underline" onClick={takePrompts.retry}>Retry</button>
          </p>
        )}
        {project && (
          <TakeRepairPanel repair={repair} candidate={candidate} proposed={proposed}
            mediaStatus={resolveTakeRepairPin(repair.pin, videoTakes, (take) => take.assetId).status}
            baselineSec={cutEnd - cutStart || null} candidateSec={cutEnd - cutStart || null}
            onSeek={ready ? (sec) => transport.seek(cutStart + sec) : null}
            neighbors={{ previous: previous?.label || previous?.sceneId || null, next: next?.label || next?.sceneId || null }} />
        )}
      </div>
    </Modal>
  );
}
