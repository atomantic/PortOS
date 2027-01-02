/**
 * Fit music to cut: shortens the selected audio track's score by taking whole beats out of its middle, so its ending is heard.
 *
 * Everything before Apply plays the original file. Apply writes one new library file and puts it on the track as one edit of the
 * lanes, which Undo takes back. Closing the panel, or the page, cancels a request that is still running.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { MUSIC_FIT_EARLY_SEC, MUSIC_FIT_FADE, MUSIC_FIT_LATE_SEC, fitSchedule, fittedScoreName } from '../../../../server/lib/musicFitJoin.js';
import { TRACK_LABEL_MAX } from '../../../../server/lib/video/videoTimelineConstraints.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { formatTimecode, plural } from '../../lib/formatters';
import { createFitPlayer } from '../../lib/musicFitPlayback.js';
import { assetUrl, fitFadePatch, stripKey } from '../../lib/videoTimelineModel';
import { applyMusicFit, planMusicFit } from '../../services/apiMusicFit.js';
import { Loader2, Play, Scissors, Square } from '../icons';
import toast from '../ui/Toast';
import { NumberField } from './VideoTimelineInspector';

// What a plan is made from. The server compares the same things before it writes.
const cutSignature = (total, tracks) => JSON.stringify([total, tracks.map(stripKey)]);
const offBy = ({ offBySec }) => (Math.abs(offBySec) < 0.005 ? 'exact length' : `${Math.abs(offBySec).toFixed(2)} s ${offBySec < 0 ? 'shorter' : 'longer'} than asked`);
const removed = ({ removedBeats, wholeBars }) => (wholeBars ? plural(removedBeats / 4, 'bar') : `${plural(removedBeats, 'beat')}, so the bar shifts`);

/**
 * What to say when a fitted score no longer ends with the picture, or null. "With the picture" is what a fit itself may
 * land on, so a new fit never starts out with the note. Only a track that still plays its whole fitted file says it: one
 * the user has trimmed by hand since ends where they chose.
 */
const offPicture = (bed, total) => {
  const fitted = fittedScoreName(bed.assetFile);
  if (!fitted || bed.offsetSec > 0.005 || Math.abs(bed.durationSec - fitted.durationSec) > 0.01) return null;
  const lateSec = bed.startSec + bed.durationSec - total;
  if (lateSec <= MUSIC_FIT_LATE_SEC && lateSec >= -MUSIC_FIT_EARLY_SEC) return null;
  return `Ends ${Number(Math.abs(lateSec).toFixed(2))} s ${lateSec < 0 ? 'before' : 'after'} the picture`;
};

function Toggle({ label, options, value, onChange }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {options.map(([key, text]) => (
        <button
          key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}
          className={`port-studio-btn pointer-coarse:min-h-11 ${value === key ? 'border-port-accent text-port-accent' : ''}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export default function FitMusicToCut({ projectId, bed, bedName, tracks, total, flush, playersRef, refreshLibrary, updateLanes }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  // An absent setting takes the plan's default.
  const [settings, setSettings] = useState({});
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState({ status: 'planning', plan: null, error: null });
  const [seamId, setSeamId] = useState(null);
  const [version, setVersion] = useState('fitted');
  // 'loading' | 'join' | 'all' while an audition runs.
  const [playing, setPlaying] = useState(null);
  const openRef = useSwapFocus(open);
  const playRef = useSwapFocus(playing !== null);
  const applyButtonRef = useSwapFocus(view.status === 'applying');
  const applyRef = useRef(null);
  const [player] = useState(createFitPlayer);
  const signature = cutSignature(total, tracks);
  const settingsKey = JSON.stringify(settings);
  // For work that ends after a later render: the cut as it is then.
  const latestRef = useRef(null);
  latestRef.current = { signature, flush, updateLanes };
  const { plan, status, error } = view;
  const seam = plan?.seams.find((entry) => entry.id === seamId) ?? plan?.seams[0];
  // Offered while this track plays a part that is itself longer than the picture left after its start.
  const playsTooMuch = bed.durationSec > total - bed.startSec + MUSIC_FIT_LATE_SEC;
  const request = () => ({
    trackIndex: tracks.indexOf(bed), assetKind: bed.assetKind, assetFile: bed.assetFile, ...settings, playedPartOnly: playsTooMuch && settings.playedPartOnly === true,
  });

  const stop = useCallback(() => {
    player.stop();
    setPlaying(null);
  }, [player]);

  // The cut and the library stop this audition when they start, as it stops them.
  useEffect(() => {
    const players = playersRef.current;
    players.stopFit = stop;
    return () => {
      players.stopFit = null;
      player.stop();
      applyRef.current?.abort();
    };
  }, [playersRef, player, stop]);

  const makePlan = async (signal) => {
    // The server plans from the saved cut.
    if (!await latestRef.current.flush()) throw new Error('Save the timeline first, then plan again.');
    signal.throwIfAborted();
    return planMusicFit(projectId, request(), { signal, silent: true });
  };
  // A changed cut, setting or retry asks for a new plan, and ends an Apply of the old one.
  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    stop();
    applyRef.current?.abort();
    setView({ status: 'planning', plan: null, error: null });
    makePlan(controller.signal).then(
      (next) => { if (!controller.signal.aborted) setView({ status: 'planned', plan: next, error: null }); },
      (failure) => { if (!controller.signal.aborted) setView({ status: 'refused', plan: null, error: failure.message }); },
    );
    return () => controller.abort();
  }, [open, signature, settingsKey, attempt, stop]);

  const audition = async (scope, which = version) => {
    playersRef.current.stopCut?.();
    playersRef.current.stopLibrary?.();
    setPlaying('loading');
    const started = await player.play({
      url: assetUrl(bed.assetKind, bed.assetFile),
      parts: fitSchedule(plan.range, seam, { joinOnly: scope === 'join', original: which === 'original' }),
      volume: Math.min(1, bed.volume ?? 1),
      onEnded: () => setPlaying(null),
    }).catch(() => {
      stop();
      toast.error('Could not play this score.');
      return false;
    });
    if (started) setPlaying(scope);
  };
  const chooseVersion = (next) => {
    setVersion(next);
    if (playing === 'join' || playing === 'all') audition(playing, next);
  };

  // The lanes as they are when the file is ready decide, not those of the render that pressed Apply.
  const adopt = ({ filename, durationSec }) => {
    const label = bed.label?.endsWith(' · fitted') ? bed.label : `${bedName.slice(0, TRACK_LABEL_MAX - 9)} · fitted`;
    return latestRef.current.signature === signature && latestRef.current.updateLanes((prev) => (cutSignature(total, prev.audio.tracks) === signature ? {
      ...prev,
      audio: {
        ...prev.audio,
        tracks: prev.audio.tracks.map((track) => (track._key === bed._key
          ? { ...track, ...fitFadePatch(track, { assetKind: 'music', assetFile: filename, label, offsetSec: 0, durationSec }, durationSec) }
          : track)),
      },
    } : prev), `fit of ${bedName}`) !== null;
  };
  const apply = async () => {
    if (applyRef.current) return;
    const controller = new AbortController();
    applyRef.current = controller;
    stop();
    setView({ status: 'applying', plan, error: null });
    try {
      const made = await applyMusicFit(projectId, { ...request(), planId: plan.planId, seamId: seam.id }, { signal: controller.signal, silent: true });
      // The library must know the file before the track names it, or the track reads as missing its source.
      await refreshLibrary();
      if (controller.signal.aborted) {
        toast('The fitted score was already written. It is in the music library.');
      } else if (adopt(made)) {
        setOpen(false);
        toast.success(`Score fitted to ${made.durationSec.toFixed(2)} s. Undo brings the original back.`);
      } else {
        setView({ status: 'refused', plan: null, error: 'The cut changed while the score was written, so the track was left alone. The fitted score is in the music library.' });
      }
    } catch (failure) {
      if (!controller.signal.aborted) setView({ status: 'refused', plan: null, error: failure.message });
    } finally {
      if (applyRef.current === controller) applyRef.current = null;
    }
  };
  const cancel = () => {
    applyRef.current?.abort();
    applyRef.current = null;
    setView({ status: 'planned', plan, error: null });
  };

  const set = (patch) => setSettings((prev) => ({ ...prev, ...patch }));
  const applying = status === 'applying';
  const targetSec = settings.targetSec ?? plan?.targetSec ?? Math.max(0, total - bed.startSec);

  if (!open) {
    const note = offPicture(bed, total);
    return (
      <>
        {note && <p className="text-xs text-port-warning">{note}</p>}
        <button ref={openRef} type="button" className="port-studio-btn w-full pointer-coarse:min-h-11" onClick={() => setOpen(true)}>
          <Scissors className="w-3 h-3" aria-hidden="true" /> {note ? 'Fit again' : 'Fit music to cut'}
        </button>
      </>
    );
  }
  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-2 rounded border border-port-border p-2 text-xs text-port-text-muted">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${id}-heading`} className="font-semibold text-port-text">Fit music to cut</h3>
        <button ref={openRef} type="button" className="port-studio-btn pointer-coarse:min-h-11" onClick={() => { applyRef.current?.abort(); stop(); setOpen(false); }}>Close</button>
      </div>
      <p>Takes beats out of the middle so the score ends with the picture. Only this track changes, and only when you apply it.</p>
      <fieldset disabled={applying} className="space-y-2">
        <legend className="sr-only">Fit settings</legend>
        <NumberField id={`${id}-target`} label="Fitted length (s)" value={targetSec} min={0.5} max={Math.max(0.5, total - bed.startSec)}
          hint="The picture left after this track starts" onCommit={(n) => set({ targetSec: n })} />
        <div className="grid grid-cols-2 items-end gap-2">
          <NumberField id={`${id}-start`} label="Keep start (s)" value={settings.protectStartSec ?? plan?.protect.startSec} onCommit={(n) => set({ protectStartSec: n })} />
          <NumberField id={`${id}-end`} label="Keep end (s)" value={settings.protectEndSec ?? plan?.protect.endSec} onCommit={(n) => set({ protectEndSec: n })} />
        </div>
        <NumberField id={`${id}-fade`} label="Join fade (s)" value={settings.fadeSec ?? MUSIC_FIT_FADE.default} step={0.01} min={MUSIC_FIT_FADE.min} max={MUSIC_FIT_FADE.max}
          onCommit={(n) => set({ fadeSec: n })} />
        {playsTooMuch && (
          <label className="flex items-center gap-2 pointer-coarse:min-h-11">
            <input type="checkbox" checked={settings.playedPartOnly ?? false} onChange={(event) => set({ playedPartOnly: event.target.checked })} />
            Fit only the part this track plays now
          </label>
        )}
      </fieldset>
      {status === 'planning' && <p role="status" className="flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> Listening for a join…</p>}
      {error && (
        <div role="alert" className="space-y-1">
          <p className="text-port-error">{error}</p>
          <p>Nothing was changed. To trim by hand instead, set Duration and Fade out above.</p>
          <button type="button" className="port-studio-btn pointer-coarse:min-h-11" onClick={() => setAttempt((n) => n + 1)}>Plan again</button>
        </div>
      )}
      {plan && (
        <>
          <fieldset disabled={applying} className="space-y-1">
            <legend className="text-port-text">Join</legend>
            {plan.seams.map((entry) => (
              <label key={entry.id} className="flex items-start gap-2 rounded px-1 py-0.5 pointer-coarse:min-h-11">
                <input type="radio" name={`${id}-seam`} className="mt-0.5" checked={entry.id === seam.id} onChange={() => { stop(); setSeamId(entry.id); }} />
                <span>
                  <span className="text-port-text">{`At ${formatTimecode(entry.outSec - plan.range.startSec, 1)}, ${entry.rating} match`}</span>
                  <span className="block">Removes {entry.removedSec.toFixed(2)} s ({removed(entry)})</span>
                </span>
              </label>
            ))}
          </fieldset>
          <p role="status">
            Plays {seam.durationSec.toFixed(2)} s of {plan.targetSec.toFixed(2)} s asked: {offBy(seam)}.
          </p>
          <Toggle label="Version to hear" value={version} onChange={chooseVersion} options={[['fitted', 'Fitted'], ['original', 'Original']]} />
          <div className="flex flex-wrap gap-1">
            {playing ? (
              <button ref={playRef} type="button" className="port-studio-btn pointer-coarse:min-h-11" onClick={stop}>
                {playing === 'loading' ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <Square className="w-3 h-3" aria-hidden="true" />} Stop
              </button>
            ) : [['join', 'Hear the join'], ['all', 'Hear it all']].map(([scope, text]) => (
              <button key={scope} ref={scope === 'join' ? playRef : undefined} type="button" className="port-studio-btn pointer-coarse:min-h-11" disabled={applying} onClick={() => audition(scope)}>
                <Play className="w-3 h-3" aria-hidden="true" /> {text}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-1">
            <button ref={applying ? undefined : applyButtonRef} type="button" className="port-btn port-btn-primary flex-1" disabled={applying} onClick={apply}>
              {applying ? <><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Writing the score…</> : 'Apply'}
            </button>
            {applying && <button ref={applyButtonRef} type="button" className="port-btn" onClick={cancel}>Cancel</button>}
          </div>
        </>
      )}
    </section>
  );
}
