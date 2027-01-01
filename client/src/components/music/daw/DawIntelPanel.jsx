/**
 * DawIntelPanel — one-click audio intelligence for the library take the DAW selection stands for:
 * analyze (tempo, key, chords, finer waveform) and sync the session to it, meter the mix, split into stems as aligned
 * lanes, route a clip through the Synth sampler or vocoder, transcribe to editable Synth lanes, align
 * lyrics, and start a Music Video from everything already cached. Results the services already hold
 * are shown as cached and reused; long jobs show their progress and can be cancelled.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { Film, Loader2, X } from '../../icons';
import MidiGatedModal from '../../install/MidiGatedModal.jsx';
import MidiInstallModal from '../../install/MidiInstallModal.jsx';
import toast from '../../ui/Toast';
import JobProgress from '../../ui/JobProgress';
import ListLoadError from '../../ui/ListLoadError';
import { MUSCRIPTOR_MODELS } from '../../../lib/muscriptorModels.js';
import { createMusicVideoFromTrack } from '../../../services/apiMusicVideoProjects.js';
import { getTrack } from '../../../services/apiTracks.js';
import { GHOST_BTN } from '../designerStyles';
import { useDawIntel } from './DawIntelProvider';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const STEM_MODES = [
  ['vocals-2', '2 stems · vocals + instrumental'],
  ['4-stem', '4 stems · vocals, drums, bass, other'],
  ['6-stem', '6 stems · adds guitar and piano'],
];
const STAGE_LABELS = {
  preparing: 'Preparing', separating: 'Separating', decoding: 'Decoding audio', 'loading-model': 'Loading model',
  'downloading-model': 'Downloading model', transcribing: 'Transcribing', saving: 'Saving',
};
const BTN = `${GHOST_BTN} min-h-9! px-2! py-1! text-xs pointer-coarse:min-h-11!`;
const SELECT = 'min-h-9 rounded border border-port-border bg-port-bg px-1.5 py-1 text-xs text-white focus:border-port-accent focus:outline-hidden pointer-coarse:min-h-11';

const Cached = ({ children }) => <span className="rounded bg-port-success/20 px-1.5 py-0.5 text-[10px] text-port-success">{children}</span>;

// The button that starts a job, and the job's progress with Cancel in its place.
function Job({ job, label, onStart, disabled, title, children }) {
  const swapRef = useSwapFocus(job.active);
  if (!job.active) return <button ref={swapRef} type="button" className={BTN} disabled={disabled} onClick={onStart} title={title}>{children}</button>;
  return (
    <JobProgress className="text-xs text-gray-300" label={job.stageLabel ?? (STAGE_LABELS[job.stage] || label)}
      percent={job.stageLabel === undefined && job.percent > 0 ? job.percent : null} barLabel={`${label} progress`}
      onCancel={job.cancel} cancelRef={swapRef} cancelClassName={BTN} cancelAriaLabel={`Cancel ${label.toLowerCase()}`}
      cancelLabel={<><X className="h-3 w-3" aria-hidden="true" /> Cancel</>} />
  );
}

function Row({ title, children }) {
  return (
    <div className="space-y-1 border-t border-port-border pt-2 first:border-t-0 first:pt-0">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{title}</h3>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

const BAND_LABELS = {
  sub: 'Sub', bass: 'Bass', upperBass: 'Upper bass', lowMids: 'Low mids', mids: 'Mids', presence: 'Presence', brilliance: 'Brilliance', air: 'Air',
};
const fmt = (value, unit = '') => (value === null || value === undefined ? '—' : `${value}${unit}`);

// The meter readings of one take, with the notes they raise. Measured, not heard.
function MixReport({ report }) {
  const stats = [
    ['Integrated', fmt(report.integratedLufs, ' LUFS')], ['Range', fmt(report.loudnessRange, ' LU')],
    ['True peak', fmt(report.truePeakDb, ' dBTP')], ['Peak to loudness', fmt(report.peakToLoudnessDb, ' dB')],
    ['Tilt', fmt(report.tiltDbPerOctave, ' dB/oct')], ['Correlation', fmt(report.correlation)], ['Below 120 Hz', fmt(report.lowCorrelation)],
  ];
  return (
    <div className="w-full space-y-2 text-xs text-gray-300" role="group" aria-label="Mix check report">
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-1">
        {stats.map(([label, value]) => (
          <div key={label} className="rounded border border-port-border bg-port-bg px-2 py-1">
            <dt className="text-[10px] uppercase tracking-wider text-gray-500">{label}</dt>
            <dd className="tabular-nums text-white">{value}</dd>
          </div>
        ))}
      </dl>
      {report.bands && (
        <p className="tabular-nums text-gray-400">
          Balance: {Object.entries(report.bands).map(([band, { shareDb }]) => `${BAND_LABELS[band] ?? band} ${fmt(shareDb)}`).join(' · ')} dB
        </p>
      )}
      {report.sections?.length > 0 && (
        <p className="tabular-nums text-gray-400">
          Every 8 bars from the take's start: {report.sections.map((section) => fmt(section.lufs)).join(' → ')} LUFS
        </p>
      )}
      <ul className="space-y-1">
        {report.findings.map((note) => (
          <li key={note.text} className={note.level === 'warn' ? 'text-port-warning' : 'text-gray-400'}>{note.text}</li>
        ))}
      </ul>
    </div>
  );
}

// `loaded` is the panel's clip track, reused when it is also the song.
function CreateMusicVideo({ trackId, loaded }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [fetched, setFetched] = useState(null);
  const own = loaded?.id === trackId ? loaded : null;
  useEffect(() => {
    if (own) return undefined;
    let live = true;
    getTrack(trackId, { silent: true })
      .then((track) => live && setFetched(track))
      .catch(() => {}); // The row then names it only as the project's song.
    return () => { live = false; };
  }, [trackId, own]);
  const song = own ?? (fetched?.id === trackId ? fetched : null);
  const create = async () => {
    setBusy(true);
    try {
      const { project, seeded } = await createMusicVideoFromTrack({ trackId }, { silent: true });
      const reused = Object.entries({ analysis: seeded.analysis, 'aligned lyrics': seeded.lyricsAligned, 'vocal stem': seeded.vocalStem, MIDI: seeded.midi })
        .filter(([, present]) => present).map(([name]) => name);
      toast.success(reused.length ? `Music Video created with the track's ${reused.join(', ')}` : 'Music Video created');
      navigate(`/music-video/${encodeURIComponent(project.id)}/setup`);
    } catch (err) {
      toast.error(err?.message || 'Could not create the Music Video');
      setBusy(false);
    }
  };
  return (
    <>
      <span className="min-w-0 max-w-full truncate text-xs text-port-text-muted">Uses {song?.title || "the project's song"}</span>
      <button type="button" className={BTN} disabled={busy} onClick={create}
        title="Start a Music Video from this song with its cached analysis, aligned lyrics, vocal stem and MIDI already in place">
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Film className="h-3 w-3" />} Create Music Video
      </button>
    </>
  );
}

export default function DawIntelPanel({ flush = false } = {}) {
  const intel = useDawIntel();
  const [mode, setMode] = useState('vocals-2');
  if (!intel) return null;
  const { target, state, data, analysis, split, transcribe, align } = intel;
  if (!target) {
    return (
      <section aria-label="Audio intelligence" className={flush ? 'text-xs text-port-text-muted' : 'rounded-lg border border-port-border bg-port-card p-3 text-xs text-gray-400'}>
        Select a clip from a library track to analyze it, split it into stems, transcribe it to MIDI or align its lyrics.
      </section>
    );
  }
  const ready = state.status === 'ready';
  const busyJob = split.active || transcribe.active || align.active;
  const cachedModes = Object.keys(data.modes);
  const hasLyrics = typeof data.track?.lyrics === 'string' && data.track.lyrics.trim().length > 0;
  const alignedLines = data.lyricCues?.cues?.filter((cue) => typeof cue.startSec === 'number').length ?? 0;
  const clip = target.clip;

  return (
    <section aria-label="Audio intelligence" className={flush ? 'space-y-2' : 'space-y-2 rounded-lg border border-port-border bg-port-card p-3'}>
      <MidiInstallModal {...transcribe.installGate} />
      <MidiGatedModal {...transcribe.gatedGate} />
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto min-w-0 truncate text-xs font-semibold uppercase tracking-wider text-gray-400">
          Audio intelligence · {data.track?.title || target.laneName}
        </h2>
        <CreateMusicVideo trackId={intel.songTrackId} loaded={data.track} />
      </div>
      {state.status === 'error' && <ListLoadError what="this track's audio intelligence" error={state.error} onRetry={intel.reload} />}
      {state.status === 'loading' && <p role="status" className="text-xs text-gray-500">Loading cached results…</p>}
      {ready && (
        <div className="space-y-2">
          <Row title="Analysis">
            <button type="button" className={BTN} disabled={intel.analyzing} onClick={intel.analyze}>
              {intel.analyzing ? <Loader2 className="h-3 w-3 animate-spin" /> : null} {analysis ? 'Reanalyze' : 'Analyze'}
            </button>
            {analysis && <Cached>Cached</Cached>}
            {analysis && (
              <span className="text-xs text-gray-300">
                {analysis.bpm ? `${analysis.bpm} BPM` : 'Tempo undetermined'} · {analysis.key ? `${analysis.key.key} ${analysis.key.mode}` : 'Key undetermined'}
                {analysis.chords?.length ? ` · ${analysis.chords.length} chords` : ''}
              </span>
            )}
            <button type="button" className={BTN} disabled={!intel.canSync} onClick={intel.syncSession}
              title="Set the session tempo, key and section markers from the analysis (one undoable edit)">Sync Session BPM &amp; Sections</button>
          </Row>

          <Row title="Mix check">
            <button type="button" className={BTN} disabled={intel.checkingMix} onClick={intel.checkMix}
              title="Meter this take like a mastering engineer: loudness, true peak, spectral balance, stereo width and low-end mono, with notes on anything outside the usual ranges">
              {intel.checkingMix ? <Loader2 className="h-3 w-3 animate-spin" /> : null} {intel.mixCheck ? 'Check again' : 'Check Mix'}
            </button>
            {intel.mixCheck && <MixReport report={intel.mixCheck} />}
          </Row>

          <Row title="Stems">
            <label className="sr-only" htmlFor="daw-stem-mode">Split mode</label>
            <select id="daw-stem-mode" className={SELECT} value={mode} disabled={split.active} onChange={(event) => setMode(event.target.value)}>
              {STEM_MODES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <Job job={split} label="Stem separation" disabled={busyJob} onStart={() => intel.splitStems(mode)}
              title="Separate with Demucs and add each stem as an aligned lane; the full mix is muted">Split into Stems</Job>
            {cachedModes.map((cached) => (
              <span key={cached} className="inline-flex items-center gap-1">
                <Cached>{STEM_MODES.find(([value]) => value === cached)?.[1].split(' · ')[0] ?? cached} cached</Cached>
                <button type="button" className={BTN} disabled={busyJob} onClick={() => intel.addCachedStems(cached)}>Add as lanes</button>
              </span>
            ))}
            {clip && (
              <>
                <button type="button" className={BTN} onClick={() => intel.routeToSynth(clip, false)}
                  title="A PortOS Synth lane that plays this clip through the sampler">Route “{clip.label.slice(0, 24)}” to Synth Sampler</button>
                <button type="button" className={BTN} onClick={() => intel.routeToSynth(clip, true)}
                  title="A PortOS Synth lane that uses this clip as the modulator of a vocoder carrier">Route to Vocoder</button>
              </>
            )}
          </Row>

          <Row title="MIDI">
            {!transcribe.active && (
              <>
                <label className="sr-only" htmlFor="daw-midi-model">MuScriptor model size</label>
                <select id="daw-midi-model" className={`${SELECT} capitalize`} value={intel.model} onChange={(event) => intel.setModel(event.target.value)}>
                  {MUSCRIPTOR_MODELS.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </>
            )}
            <Job job={transcribe} label="MIDI transcription" disabled={busyJob} onStart={() => transcribe.start(target.trackId)}
              title="Transcribe this take with MuScriptor (local; installs on first use)">{data.midi ? 'Transcribe again' : 'Transcribe to MIDI'}</Job>
            {data.midi && (
              <>
                <Cached>Cached · {data.midi.model}</Cached>
                <button type="button" className={BTN} onClick={intel.addMidiLanes}>Add as Editable Synth Lanes</button>
                <button type="button" className={BTN} onClick={intel.downloadMidi}>Download .mid</button>
              </>
            )}
          </Row>

          <Row title="Lyrics">
            <Job job={align} label="Lyric alignment" disabled={!hasLyrics || busyJob} onStart={() => align.start()}
              title={hasLyrics ? 'Time each lyric line against this take (uses a separated vocal stem when one exists)' : 'Add lyrics to the track first'}>
              {alignedLines ? 'Re-align Lyrics' : 'Align Lyrics'}
            </Job>
            {alignedLines > 0 && <Cached>{alignedLines} lines aligned</Cached>}
            {!hasLyrics && <span className="text-xs text-gray-500">This track has no lyrics to align.</span>}
          </Row>
        </div>
      )}
    </section>
  );
}
