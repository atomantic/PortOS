import { useId, useMemo, useRef, useState } from 'react';
import useKeyCapture from '../../../hooks/useKeyCapture.js';
import useMediaQuery from '../../../hooks/useMediaQuery.js';
import { noPointerFocusSurfaceProps } from '../../../lib/a11yKeyboard.js';
import { formatTimecode } from '../../../lib/formatters.js';
import Modal from '../../ui/Modal.jsx';
import { SECONDARY_BUTTON } from './sceneCardProps.js';
import TakeComparePane from '../TakeComparePane.jsx';
import useTakeCompareTransport from '../useTakeCompareTransport.js';

const SELECT_CLASS = 'min-h-11 w-full min-w-0 rounded border border-port-border bg-port-bg px-2 text-sm';

function newestFirst(a, b) {
  return (b.createdAt || '').localeCompare(a.createdAt || '');
}

export default function SceneTakeCompareModal({ scene, videoTakes, songUrl, preMusic, aspect, onClose, onSelect, busy }) {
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
              matched={matched} focused={slot === focus} busy={busy} onSelect={onSelect} />
          ))}
        </div>
      </div>
    </Modal>
  );
}
