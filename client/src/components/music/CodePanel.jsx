/**
 * CodePanel — the Music Designer's "Code" engine.
 *
 * The chosen AI provider writes the track as code in the picked language
 * (Strudel, Tone.js, SuperCollider or PortOS Synth). The code lands in an editable box, and Play runs it
 * in a sandboxed player frame (`strudelFrame.js`): an opaque-origin
 * `<iframe sandbox="allow-scripts">` whose CSP blocks all network access. LLM
 * code therefore never runs in the PortOS origin, and an error it throws is
 * reported back and shown inline without breaking the page.
 *
 * "Save as take" records the code in the frame for the chosen length and
 * uploads the WAV into the track's render history (`engine: 'code'`).
 *
 * A Code Animation soundtrack reuses the panel: `scene` (the animation script)
 * and `fixedLengthSec` (the film's length) join the brief, and `resolveTrackId`
 * creates the soundtrack track on the first save.
 *
 * PortOS Synth, the score language, ships demo songs (the demo buttons, the
 * studio's library, or `initialLanguage` with `loadDemo`) so the engine can be
 * heard without an AI provider.
 *
 * `initialLanguage` follows its host: a change switches the panel, and
 * `onLanguageChange` reports the buttons back so the host can keep the
 * language in the URL (`MusicCodeStudio`).
 *
 * The LLM call fires only from the Write/Revise buttons (no cold-bootstrap LLM
 * calls). The latest code is remembered per viewer in localStorage, tagged
 * with the language it was written in, so a reload doesn't lose it.
 */

import { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Download, Loader2, Music, Save, Wand2 } from '../icons';
import { ComposerOptions, Audition } from './studio/ComposerOptions';
import FavoritePhrases from './studio/FavoritePhrases';
import SectionEditor, { BlankScore } from './studio/SectionEditor';
import { scoreStarter } from './studio/scoreStarters';
import { ImportSample } from './studio/StudioInputs';
import TakeComparison from './studio/TakeComparison';
import LiveRemix from './studio/LiveRemix';
import StudioRoll from './studio/StudioRoll';
import StemAndAnalysis from './studio/StemAndAnalysis';
import CodeSongLibrary from './studio/CodeSongLibrary';
import toast from '../ui/Toast';
import ModelInputPreview from '../media/ModelInputPreview';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { clamp, formatCount, formatTimecode } from '../../lib/formatters';
import { downloadBlob } from '../../lib/downloadBlob.js';
import SuperColliderStage from './SuperColliderStage';
import { findStudioSections } from './studio/studioCode';
import StudioDeck from './studio/StudioDeck';
import StudioEditor from './studio/StudioEditor';
import ScoreStage from './ScoreStage';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import SynthAudioReference from './studio/SynthAudioReference.jsx';
import { previewMusicCode, writeMusicCode } from '../../services/apiMusic.js';
import { getRuns, getRunOutput } from '../../services/apiRuns.js';
import { renderTrackCode } from '../../services/apiTracks.js';
import {
  STRUDEL_VERSION, TONE_VERSION, buildStrudelFrameDoc, buildToneFrameDoc,
} from './strudelFrame';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';
import { SYNTH_VERSION } from './synthFrame';
import { SONG_SYNTH_DEMOS, SONG_SYNTH_TEMPLATE } from '../../../../server/lib/songSynth/songSynthDemo.js';
import { showBoardUndoToast } from '../musicVideo/BoardUndoToast';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';
import {
  DEFAULT_LAYER_GAIN, LAYER_GAIN_MAX, LAYER_GAIN_MIN, LAYER_GAIN_STEP,
  NON_SIMPLE_STACK_MESSAGE, formatLayerGain,
} from './codeLayers';

import useCodeFrame from './useCodeFrame';
import useScoreStudio from './useScoreStudio';

const CODE_KEY = 'portos.musicDesigner.strudelCode';
// Real-time recording and SuperCollider keep their own two-minute budget.
const TAKE_SEC = { MIN: 4, MAX: 120, DEFAULT: 30 };

// Extract a 1-based line number from parser/runtime errors such as
// "Unexpected token (3:12)", "SyntaxError at line 3", or "<anonymous>:3:12".
const extractErrorLine = (message) => {
  if (typeof message !== 'string') return null;
  const match = message.match(/\bline\s*:?\s*(\d+)\b/i)
    || message.match(/\((\d+):\d+\)/)
    || message.match(/:(\d+):\d+\b/);
  if (!match) return null;
  const line = Number(match[1]);
  return Number.isInteger(line) && line > 0 ? line : null;
};

const selectErrorLine = (textarea, message) => {
  if (!textarea) return;
  const lineNumber = typeof message === 'number' ? message : extractErrorLine(message);
  if (!lineNumber) return;
  const lines = textarea.value.split('\n');
  if (lineNumber > lines.length) return;
  let start = 0;
  for (let i = 0; i < lineNumber - 1; i += 1) start += lines[i].length + 1;
  const end = start + lines[lineNumber - 1].length;
  const active = document.activeElement;
  if (active !== textarea && (!active || active === document.body || active.tagName === 'BUTTON')) {
    textarea.focus();
  }
  textarea.setSelectionRange(start, end);
  // The studio editor's field never scrolls itself; bring the line into its scrolling box.
  const box = textarea.closest('[data-studio-editor]');
  if (box && lines.length > 1) {
    const lineHeight = textarea.scrollHeight / lines.length;
    const top = (lineNumber - 1) * lineHeight;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - lineHeight * 2) {
      box.scrollTop = Math.max(0, top - box.clientHeight / 3);
    }
  }
};

// Each browser language's frame document are static per version, so build each once.
const LANGUAGES = {
  strudel: {
    label: 'Strudel',
    docsUrl: 'https://strudel.cc',
    version: STRUDEL_VERSION,
    frameDoc: buildStrudelFrameDoc(),
    placeholder: 'setcps(0.5)\nstack(\n  note("<c3 ab2 f2 g2>").s("sawtooth").lpf(600),\n  s("sbd*4"),\n)',
  },
  tonejs: {
    label: 'Tone.js',
    docsUrl: 'https://tonejs.github.io/',
    version: TONE_VERSION,
    frameDoc: buildToneFrameDoc(),
    placeholder: 'const synth = new Tone.PolySynth(Tone.Synth).toDestination();\nconst pattern = new Tone.Pattern((time, note) => {\n  synth.triggerAttackRelease(note, "8n", time);\n}, ["C3", "Eb3", "G3", "Bb3"]);\npattern.start(0);\nTone.getTransport().bpm.value = 120;\nTone.getTransport().start();',
  },
  // Rendered server-side in a contained runtime (SuperColliderStage), not in the
  // browser frame: no frameDoc, and the take is saved from the server's preview.
  supercollider: {
    label: 'SuperCollider',
    docsUrl: 'https://supercollider.github.io/',
    version: '3.14',
    frameDoc: null,
    serverRendered: true,
    placeholder: 'SynthDef(\\pad, { |out=0, freq=220, amp=0.15, gate=1|\n  var sig = Splay.ar(Saw.ar(freq * [1, 1.005]) * 0.3);\n  sig = sig * EnvGen.kr(Env.asr(0.5, 1, 1), gate, doneAction: 2);\n  Out.ar(out, sig * amp);\n}).add;\n\nPbind(\\instrument, \\pad, \\degree, Pseq([0, 2, 4, 7], inf), \\dur, 2)',
  },
  // Our own language and engine: compiled in a zero-network opaque-origin
  // iframe (ScoreStage) and played by songSynthEngine.js in an AudioWorklet. Built-in sounds need no setup.
  synth: {
    label: 'PortOS Synth',
    docsUrl: null,
    version: SYNTH_VERSION,
    frameDoc: null,
    demo: SONG_SYNTH_DEMOS[0],
    // Further demos, each with its own button beside the first.
    moreDemos: SONG_SYNTH_DEMOS.slice(1),
    placeholder: 'const kick = sound("kick*4");\nconst bass = note("c2 ~ g1 ~").sound("sawtooth").lpf(500).gain(0.8).duck(0.6);\nconst keys = chord("<Cm7 Abmaj7>").voicing().sound("supersaw").gain(0.3).room(0.3);\n\nexport default song(\n  { title: "Eight bars", bpm: 104, bars: 8 },\n  { kick, bass, keys },\n);',
  },
};
export const supportsCodeLanguage = (language) => Object.hasOwn(LANGUAGES, currentLanguage(language));
const DEFAULT_LANGUAGE = 'strudel';
// The library opens any language listed here; a retired one opens in its successor.
const LANGUAGE_LABELS = {
  ...Object.fromEntries(Object.entries(LANGUAGES).map(([id, { label }]) => [id, label])),
  walzer: 'Walzer (opens in PortOS Synth)',
};
// Every shipped demo, for the song library.
const LIBRARY_DEMOS = Object.entries(LANGUAGES).flatMap(([language, { demo, moreDemos = [] }]) => (
  demo ? [demo, ...moreDemos].map((entry) => ({ id: `${language}-${entry.title}`, title: entry.title, language, song: entry.song })) : []
));

// Only the most recent code (and the language it was written in) is kept —
// one record per storage key, tagged with its draft track. Hosts that are not
// editing a track's draft (the Music Code tab) pass their own `storageKey` so
// they never overwrite the designer's record.
// A requested language (a `?lang=` link) wins; the stored code is kept only
// when it was written in that language. `replaced` is the stored code a
// requested language set aside, so a demo load can still offer it back.
// `fallbackLanguage` is what a host with nothing stored opens on.
const readStoredCode = (draftId, requestedLanguageId, fallbackLanguage, storageKey = CODE_KEY) => {
  const stored = safeReadJsonStorage(storageKey);
  const requestedLanguage = currentLanguage(requestedLanguageId);
  const matches = !!draftId && stored?.trackId === draftId;
  const fallback = LANGUAGES[fallbackLanguage] ? fallbackLanguage : DEFAULT_LANGUAGE;
  const storedLanguage = matches && LANGUAGES[currentLanguage(stored.language)] ? currentLanguage(stored.language) : fallback;
  const storedCode = matches && typeof stored.code === 'string' ? stored.code : '';
  if (LANGUAGES[requestedLanguage] && requestedLanguage !== storedLanguage) {
    return { code: '', language: requestedLanguage, replaced: { code: storedCode, language: storedLanguage } };
  }
  return { code: storedCode, language: storedLanguage, replaced: null };
};

function FrameTransport({ frame, language, lang, hasCode, savePhase, studio, lengthField, saveButton, takeLength }) {
  const { frameRef, frameReady, frameState, frameTimeline, controls, paletteWarning } = frame;
  const playing = frameState === 'playing';
  return (
    <div className="order-3 min-w-0 space-y-2 @4xl:order-none">
      <iframe
        key={language}
        ref={frameRef}
        title={`${lang.label} ${lang.version} player`}
        // Opaque origin (no allow-same-origin): the LLM's code gets no access
        // to PortOS cookies, storage, or DOM. Do not widen this.
        sandbox="allow-scripts"
        allow="autoplay"
        srcDoc={lang.frameDoc}
        className="h-10 w-full rounded border border-port-border bg-port-bg"
      />
      <div className="grid gap-3">
        <StudioDeck
          timeline={frameTimeline}
          playing={playing}
          canPlay={frameReady && hasCode && !savePhase}
          canStop={frameReady && savePhase !== 'uploading' && (playing || frameState === 'blocked' || savePhase === 'recording')}
          playingLabel="Re-run"
          controls={controls}
          engineInfo={`${lang.label} ${lang.version}`}
        />
      </div>
      <div className="flex flex-wrap items-end gap-2">
        {studio && <div className="w-28">{lengthField}</div>}
        {saveButton}
      </div>
      {frameState === 'blocked' && (
        <p className="text-xs text-port-warning">The browser is holding audio back. Click “Enable audio” in the player above.</p>
      )}
      {language === 'strudel' && paletteWarning && (
        <p role="status" className="text-xs text-port-warning">{paletteWarning}</p>
      )}
      {!studio && (
        <p className="text-xs text-gray-500">
          Saving plays the code in real time while it records, so a {takeLength}s take takes that long.
        </p>
      )}
    </div>
  );
}

function ScoreTransport({ score, trackId, onGuide, visual, onFocusLane, busy, disabled, studio, code, editorRef, lengthField, loadDemoSong, saveButton, takeLength }) {
  const { songKey, setLoop, scorePlayback, shown, laneNames, editWindows, canEditWindows } = score;
  const lang = LANGUAGES.synth;
  return (
    <>
      <StudioDeck
        key={songKey}
        onLoop={setLoop}
        score={scorePlayback?.score ?? null}
        peaks={scorePlayback?.peaks ?? null}
        error={scorePlayback?.error ?? ''}
        playing={!!scorePlayback?.playing}
        paused={!!scorePlayback?.paused}
        busy={!!scorePlayback?.busy}
        canPlay={!!scorePlayback?.canPlay}
        controls={scorePlayback?.controls}
        engineInfo={scorePlayback?.info ?? ''}
        visual={visual}
        onLocate={(name) => {
          if (visual) { onFocusLane(name); return; }
          const section = findStudioSections(shown, laneNames).find((item) => item.name === name);
          const editor = editorRef.current;
          if (!section || !editor) { toast.error('No separate declaration for this lane'); return; }
          editor.focus();
          selectErrorLine(editor, section.startLine + 1);
        }}
        onEditWindows={editWindows}
        canEditWindows={canEditWindows}
      />
      <div className="order-5 min-w-0 space-y-2 @4xl:order-none">
      {studio && scorePlayback?.engineScore && (
        <>
          <TakeComparison key={trackId || songKey} transportPlaying={scorePlayback.playing} trackId={trackId} source={scorePlayback.source} score={scorePlayback.engineScore} controls={scorePlayback.controls}
            disabled={busy || disabled || scorePlayback.source !== code} onGuide={onGuide} onOpen={(next) => score.replaceSong(next)} />
          <StemAndAnalysis score={scorePlayback.engineScore} controls={scorePlayback.controls} disabled={busy || disabled || scorePlayback.source !== code} />
        </>
      )}
      <div className="flex flex-wrap items-end gap-2">
        {studio && <div className="w-28">{lengthField}</div>}
        {!studio && [lang.demo, ...(lang.moreDemos || [])].map((demo, index, demos) => (
          <button
            key={demo.title}
            type="button"
            onClick={() => loadDemoSong('synth', undefined, demo)}
            disabled={disabled || busy || code === demo.song}
            className={code.trim() ? GHOST_BTN : index === 0 ? PRIMARY_BTN : GHOST_BTN}
          >
            <Music className="h-4 w-4" />
            <span>{demos.length > 1 ? `Demo: ${demo.title}` : 'Demo song'}</span>
          </button>
        ))}
        {saveButton}
      </div>
      {!scorePlayback?.score && (
        <p className="text-xs text-gray-500">Play the song before saving a take.</p>
      )}
      {scorePlayback?.error && (
        <p role="status" className="text-xs text-gray-500">Fix the compile error before saving. The broken edit is not recorded.</p>
      )}
      {!studio && (
        <p className="text-xs text-gray-500">
          {`Save renders ${takeLength}s from the accepted song.`}
        </p>
      )}
      </div>
    </>
  );
}

function LayerGains({ frame, disabled }) {
  const { parsedLayers, draftGains, handleLayerSliderChange, handleLayerSliderKeyUp, commitLayerGain } = frame;
  if (!parsedLayers || parsedLayers.empty) return null;
  return parsedLayers.ok ? (
    <div role="region" aria-label="Layer gain mixer" className="rounded border border-port-border bg-port-bg/60 p-3 space-y-2">
      <span className={LABEL_CLASS}>Layer gains</span>
      <div className="space-y-2">
        {parsedLayers.layers.map((layer) => {
          const sliderId = `music-code-layer-gain-${layer.index}`;
          const value = draftGains[layer.index] ?? layer.gain ?? DEFAULT_LAYER_GAIN;
          return (
            <div key={layer.index} className="flex items-center gap-3 min-w-0">
              <label htmlFor={sliderId} className="w-28 shrink-0 truncate font-mono text-xs text-gray-300" title={layer.label}>
                {layer.label}
              </label>
              <input
                id={sliderId}
                type="range"
                min={LAYER_GAIN_MIN}
                max={LAYER_GAIN_MAX}
                step={LAYER_GAIN_STEP}
                value={value}
                disabled={disabled}
                onChange={(event) => handleLayerSliderChange(layer.index, event.target.value)}
                onPointerUp={(event) => commitLayerGain(layer.index, Number(event.currentTarget.value))}
                onKeyUp={(event) => handleLayerSliderKeyUp(layer.index, event)}
                onBlur={() => commitLayerGain(layer.index)}
                className="min-w-0 flex-1 accent-port-accent"
              />
              <span className="w-10 shrink-0 text-right font-mono text-xs tabular-nums text-gray-300">
                {formatLayerGain(value)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  ) : (
    <p className="text-xs text-gray-500">{NON_SIMPLE_STACK_MESSAGE}</p>
  );
}

function WriteButtons({ write, writing, hasCode, disabled, constrained, canRevise, codeOverLimit, hasAudioReference }) {
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={() => write('fresh')} disabled={disabled || constrained} className={hasCode ? GHOST_BTN : PRIMARY_BTN}>
        {writing === 'fresh' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Code2 className="h-4 w-4" />}
        <span>{writing === 'fresh' ? 'Writing…' : hasAudioReference ? 'Write from reference' : hasCode ? 'Write from scratch' : 'Write the code'}</span>
      </button>
      {hasCode && (
        <button type="button" onClick={() => write('revise')} disabled={disabled || codeOverLimit || !canRevise} className={PRIMARY_BTN}>
          {writing === 'revise' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
          <span>{writing === 'revise' ? 'Revising…' : 'Revise code'}</span>
        </button>
      )}
    </div>
  );
}

function Composer({ score, busy, disabled, code, writing, brief, filmTooLong, write }) {
  const { direction, setDirection, laneNames, loop, instructions, canRevise, variation, scorePlayback, shown,
    setVariation, refreshScore, replaceSong, history, setHistory } = score;
  return (
    <>
      <ComposerOptions score={scorePlayback?.engineScore} options={direction} onChange={setDirection} names={laneNames ?? []} loop={loop} disabled={busy || disabled} />
      {instructions.length > 4000 && <p role="alert">Direction exceeds 4,000 characters. Reduce the number of locked tracks.</p>}
      {!canRevise && !variation && <p role="status">Compile the original song before revising a selection.</p>}
      {variation && <Audition variation={variation} ready={scorePlayback?.source === shown && !scorePlayback.error}
        original={code} writing={!!writing}
        change={(next) => { setVariation(next); refreshScore(); }}
        again={variation.alternates.length < 4 && brief && !disabled && instructions.length <= 4000 && !filmTooLong
          ? () => write(variation.mode) : null}
        accept={() => replaceSong(variation.code)} discard={() => { setVariation(null); refreshScore(); }} />}
      {!!history.length && !variation && (
        <button type="button" disabled={busy || disabled} className={GHOST_BTN}
          onClick={() => { replaceSong(history[0]); setHistory(history.slice(1)); }}>
          Undo revision ({history.length})
        </button>
      )}
    </>
  );
}

function SaveTake({ isScoreEngine, score, frame, code, take, disabled, recordedSec, takeSec }) {
  const { scorePlayback } = score;
  const { savePhase } = take;
  const ready = isScoreEngine
    ? scorePlayback?.score && scorePlayback.source === code && !scorePlayback.error
    : frame.frameReady && code.trim();
  return (
    <>
      <button
        type="button"
        onClick={isScoreEngine ? score.saveScoreTake : frame.save}
        disabled={disabled || take.saveBlocked || !ready}
        className={PRIMARY_BTN}
      >
        {savePhase ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        <span>{savePhase === 'recording' ? 'Recording…' : savePhase === 'uploading' ? 'Saving…' : 'Save as take'}</span>
      </button>
      {savePhase === 'recording' && (
        <span className={`${isScoreEngine ? 'pb-2 ' : ''}text-xs font-mono tabular-nums text-gray-500`}>
          {formatTimecode(recordedSec)}{' / '}{formatTimecode(takeSec)}
        </span>
      )}
    </>
  );
}

function ScoreTools({ score, focus, onFocusLane, code, starter, disabled, loadLibrarySong, children }) {
  const { scorePlayback, loop, applyStudio } = score;
  const compiled = scorePlayback?.source === code && !scorePlayback.error;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {starter && <button type="button" className={PRIMARY_BTN} disabled={disabled} onClick={() => loadLibrarySong(starter)}>Load {starter.title}</button>}
        <button type="button" className={GHOST_BTN} disabled={disabled}
          onClick={() => loadLibrarySong(scoreStarter({ kind: 'ambient', seed: Math.floor(Math.random() * 2147483648) }))}>
          New ambient sketch
        </button>
      </div>
      <BlankScore disabled={disabled} onLoad={loadLibrarySong} />
      <FavoritePhrases source={code} loop={loop} onLoad={loadLibrarySong}
        score={scorePlayback?.engineScore} disabled={disabled}
        canCapture={compiled} />
      {children}
      {compiled && scorePlayback.engineScore && (
        <>
          <LiveRemix loop={loop} key={code} score={scorePlayback.engineScore} source={code} onChange={applyStudio}
            controls={scorePlayback.controls} playing={scorePlayback.playing} disabled={disabled} />
          <SectionEditor key={code} original={scorePlayback.original ?? scorePlayback.engineScore} score={scorePlayback.engineScore}
            loop={loop} source={code} disabled={disabled} onChange={applyStudio} />
          <StudioRoll key={focus?.name} focusLane={focus?.name} focusPart={focus?.part}
            performed={scorePlayback.engineScore} controls={scorePlayback.controls} playing={scorePlayback.playing}
            score={scorePlayback.original ?? scorePlayback.engineScore} source={code} disabled={disabled}
            onChange={(source, name, part) => { onFocusLane(name, part); applyStudio(source); }} />
        </>
      )}
    </>
  );
}

function InputPreviews({ description, lyrics, scene, language, fixedLengthSec, score, synthStudio, code, enabled, audioReference }) {
  const { instructions, originalError, constrained } = score;
  const freshBody = {
    description: description.trim(), lyrics: lyrics.trim(), scene, guidance: instructions, language,
    ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
    ...(audioReference ? { audioReference } : {}),
  };
  const separateInputs = synthStudio && !!code.trim();
  const freshPreview = useModelInputPreview(previewMusicCode, freshBody, { enabled: separateInputs && enabled && !constrained });
  const sentPreview = useModelInputPreview(previewMusicCode, {
    ...freshBody,
    ...(separateInputs ? { current: code } : {}),
    ...(language === 'synth' && code.trim() && originalError ? { compileError: originalError } : {}),
  }, { enabled });

  const sentInput = <ModelInputPreview preview={sentPreview} prompt={description.trim()} />;
  if (!separateInputs) return sentInput;
  return (
    <>
      <details><summary className="cursor-pointer text-xs">Revision input</summary>{sentInput}</details>
      {!constrained && <details><summary className="cursor-pointer text-xs">New song input</summary>
        <ModelInputPreview preview={freshPreview} prompt={description.trim()} />
      </details>}
    </>
  );
}

export default function CodePanel({
  trackId, disabled = false, description = '', lyrics = '', title = '',
  providerId, model, effort, providerPicker, onRendered,
  scene = '', fixedLengthSec = null, draftKey = null, resolveTrackId = null,
  initialLanguage = null, defaultLanguage = null, loadDemo = false, onDemoLoaded = null, onLanguageChange = null,
  storageKey = CODE_KEY, layout = 'panel', starter = null, briefField = null, briefOverLimit = false, onSongLoaded = null,
  remixSong = null, onRemixLoaded = null, songLink = null,
}) {
  // 'studio' is the full-width Code tab: the AI row sits above the code, the song
  // library replaces the demo buttons and the explanatory copy is dropped.
  const studio = layout === 'studio';
  const [loadedTitle, setLoadedTitle] = useState('');
  const loadedSongRef = useRef(null);
  const appliedRemixRef = useRef(null);
  const mountedRef = useMounted();
  const editorRef = useRef(null);
  const draftId = draftKey || trackId;
  const initialStored = useMemo(() => readStoredCode(draftId, initialLanguage, defaultLanguage, storageKey), [draftId]);
  const [code, setCode] = useState(initialStored.code);
  const [language, setLanguage] = useState(initialStored.language);
  const synthStudio = studio && language === 'synth';
  const [collapsed, setCollapsed] = useState(false);
  const [focus, setFocus] = useState(null);
  const visual = synthStudio && collapsed;
  const onFocusLane = (name, part = 0) => setFocus({ name, part });
  const [guidance, setGuidance] = useState('');
  const [referenceSummary, setReferenceSummary] = useState('');
  const [referenceKey, setReferenceKey] = useState(0);
  const audioReference = synthStudio ? referenceSummary : '';
  // Raw field text, clamped only when used (same as the waveform panel).
  const [lengthInput, setLengthInput] = useState(String(TAKE_SEC.DEFAULT));
  // Until the length field is typed in, a score song's take is as long as the song.
  const lengthTypedRef = useRef(false);
  const [writeError, setWriteError] = useState('');
  const [downloadableSource, setDownloadableSource] = useState(null);
  const [recovering, setRecovering] = useState(false);
  const [writing, setWriting] = useState(null); // 'fresh' | 'revise' | null
  const languageRef = useRef(language);
  languageRef.current = language;
  // null → not saving; 'recording' → the frame is capturing; 'uploading' → sending the WAV.
  const [savePhase, setSavePhase] = useState(null);
  const [recordedSec, setRecordedSec] = useState(0);
  const [takeSec, setTakeSec] = useState(TAKE_SEC.DEFAULT);
  const saveContextRef = useRef({});
  // The track resolveTrackId created, held across re-renders until the parent passes it down.
  const createdTrackRef = useRef(null);
  saveContextRef.current = { trackId: trackId || createdTrackRef.current, description, title, onRendered };
  const codeOverLimit = isTextOverLimit(code, MUSIC_CODE_MAX);
  const brief = description.trim() || scene.trim() || audioReference;
  const filmTooLong = language !== 'synth' && !!fixedLengthSec && fixedLengthSec > TAKE_SEC.MAX;
  const hasCode = !!code.trim();
  const lang = LANGUAGES[language];
  const serverRendered = !!lang.serverRendered;
  const isScoreEngine = language === 'synth';
  const takeLength = fixedLengthSec || clamp(Number(lengthInput) || TAKE_SEC.DEFAULT, isScoreEngine ? 1 : TAKE_SEC.MIN, isScoreEngine ? Infinity : TAKE_SEC.MAX);
  const uploadTake = async (id, wav, durationSec, provenance = null) => {
    const { description: prompt, title: takeTitle, onRendered: done } = saveContextRef.current;
    setSavePhase('uploading');
    const form = new FormData();
    form.append('track', new Blob([wav], { type: 'audio/wav' }), 'code-take.wav');
    if (prompt.trim()) form.append('prompt', prompt.trim());
    if (takeTitle.trim()) form.append('title', takeTitle.trim());
    if (provenance?.codeLanguage) form.append('codeLanguage', provenance.codeLanguage);
    if (provenance?.codeSource) form.append('codeSource', provenance.codeSource);
    if (provenance?.runtimeVersion) form.append('runtimeVersion', provenance.runtimeVersion);
    if (Number.isInteger(provenance?.seed)) form.append('seed', String(provenance.seed));
    if (Number.isInteger(provenance?.tempoBpm)) form.append('tempoBpm', String(provenance.tempoBpm));
    const res = await renderTrackCode(id, form, { silent: true })
      .catch((err) => { toast.error(err?.message || 'Could not save the take'); return null; });
    if (!mountedRef.current) return;
    setSavePhase(null);
    if (!res?.track || saveContextRef.current.trackId !== id) return;
    toast.success(`Saved the code take (${res.durationSec ?? Math.round(durationSec)}s)`);
    done?.(res.track);
  };

  // A soundtrack's track is created on the first save, so viewing never makes one.
  const ensureTrackId = async () => {
    if (trackId || createdTrackRef.current) return trackId || createdTrackRef.current;
    const id = await resolveTrackId?.().catch((err) => { toast.error(err?.message || 'Could not create the track'); return null; });
    if (id) {
      createdTrackRef.current = id;
      saveContextRef.current = { ...saveContextRef.current, trackId: id };
    }
    return id || null;
  };

  const beginRecording = (seconds) => {
    setTakeSec(seconds);
    setRecordedSec(0);
    setSavePhase('recording');
  };
  const take = {
    takeLength, fixedLengthSec, lengthTypedRef, savePhase, setSavePhase, setRecordedSec, beginRecording,
    saveContextRef, mountedRef, uploadTake, trackId: trackId || createdTrackRef.current, ensureTrackId, lang,
    saveBlocked: codeOverLimit || briefOverLimit || filmTooLong,
  };
  const frame = useCodeFrame({ code, language, languageRef, editorRef, selectErrorLine, replaceCode, take });
  const score = useScoreStudio({ code, language, synthStudio, disabled: disabled || !!writing || !!savePhase, guidance, replaceCode, take });
  const { scorePlayback, variation, originalError, instructions, canRevise, constrained,
    shown, laneNames, refreshScore, songKey, scoreRefresh, setScorePlayback } = score;
  const busy = !!writing || !!savePhase || !!variation;
  const locked = disabled || busy;
  const rememberCode = (next, lang = language) => {
    const id = draftKey || saveContextRef.current.trackId;
    if (id) safeWriteJsonStorage(storageKey, { trackId: id, code: next, language: lang });
  };

  // Keep code authored before the Designer's track existed when that same
  // session gains its persisted id. Existing soundtrack callers use draftKey.
  const previousDraftIdRef = useRef(draftId);
  useEffect(() => {
    const previous = previousDraftIdRef.current;
    previousDraftIdRef.current = draftId;
    if (!previous && draftId && code) rememberCode(code);
  }, [draftId]);

  function replaceCode(next, { target = language, clearHistory = false, typing = false, notify = true } = {}) {
    setWriteError('');
    const switching = target !== languageRef.current;
    frame.reset({ switching, typing });
    score.reset({ clearHistory: switching || clearHistory, typing });
    setCode(next);
    if (!typing) rememberCode(next, target);
    if (switching || clearHistory) {
      setFocus(null);
      setGuidance('');
      setReferenceSummary('');
      setReferenceKey(key => key + 1);
    }
    if (switching) {
      lengthTypedRef.current = false;
      setLengthInput(String(TAKE_SEC.DEFAULT));
      setLanguage(target);
      if (notify) onLanguageChange?.(target);
    }
  }

  // Switching languages invalidates the code in the box (it's the wrong
  // dialect for the new frame), so clear it and remount the player fresh.
  const switchLanguage = (next) => {
    if (next === languageRef.current || busy) return;
    replaceCode('', { target: next });
  };

  // A host that keeps the language in the URL (`/music/code/:language`) moves
  // the panel when the address changes (a ⌘K link, Back).
  useEffect(() => {
    if (LANGUAGES[currentLanguage(initialLanguage)]) switchLanguage(currentLanguage(initialLanguage));
  }, [initialLanguage]);

  // Put the shipped demo song in the editor. Code it replaces (in any
  // language) comes back, language and all, from the toast's Undo, so loading
  // the demo never silently loses work.
  const loadDemoSong = (target, previous = { code, language }, demo = LANGUAGES[target]?.demo, onUndo = null, notify = true) => {
    if (!demo) return;
    replaceCode(demo.song, { target, clearHistory: true, notify });
    const kept = previous?.code?.trim() && (previous.code !== demo.song || previous.language !== target) ? previous : null;
    showBoardUndoToast(demo.toast || `Loaded "${demo.title}". Press Play to hear it.`, kept && (async () => {
      replaceCode(kept.code, { target: kept.language, clearHistory: true, notify });
      onUndo?.(kept.language);
      return true;
    }), !!kept);
  };

  // A song picked in the library, a demo or a saved take, loads the same way. The
  // parent learns which saved track it came from, so the next take joins that track.
  const loadLibrarySong = (song, toast = '', notify = true) => {
    const target = currentLanguage(song.language);
    if (!supportsCodeLanguage(target)) return;
    createdTrackRef.current = null;
    lengthTypedRef.current = false;
    // Undo puts the earlier code back, so it also puts back which song that code was.
    const earlier = loadedSongRef.current;
    const loaded = { title: song.title, trackId: song.trackId || null, ...(song.renderId && { renderId: song.renderId, language: target }) };
    const remember = (which, editorLanguage) => {
      loadedSongRef.current = which;
      setLoadedTitle(which?.title || '');
      onSongLoaded?.(which, editorLanguage);
    };
    // The studio host keeps the selected take and language in one URL update.
    loadDemoSong(target, undefined, { title: song.title, song: song.code, toast }, (previousLanguage) => remember(earlier, previousLanguage), notify && !onSongLoaded);
    if (target === 'supercollider') {
      loaded.code = song.code;
      loaded.seed = song.seed;
      if (Number.isFinite(song.durationSec)) setLengthInput(String(song.durationSec));
    }
    remember(loaded, target);
    return target;
  };

  useEffect(() => {
    if (!remixSong) {
      appliedRemixRef.current = null;
      return;
    }
    if (busy || appliedRemixRef.current === remixSong) return;
    appliedRemixRef.current = remixSong;
    const target = loadLibrarySong(remixSong, '', false);
    if (target) onRemixLoaded?.(target);
  }, [remixSong, busy]);
  // Start in the selected language, without reusing the saved track's identity.
  const startNewTrack = () => loadLibrarySong({
    title: '', language, code: isScoreEngine ? SONG_SYNTH_TEMPLATE : '',
  }, isScoreEngine ? 'Started a new track. Press Play to hear it.' : 'Started a new track. Describe it or enter code.');

  // A demo link (`/music/code/synth?demo=1`) opens that language with its demo
  // loaded; a link that names no language with a demo gets the PortOS Synth one.
  useEffect(() => {
    if (!loadDemo) return;
    if (!busy) loadDemoSong(LANGUAGES[currentLanguage(initialLanguage)]?.demo ? currentLanguage(initialLanguage) : 'synth', initialStored.replaced || { code, language });
    onDemoLoaded?.();
  }, [loadDemo]);

  const write = async (mode) => {
    if (briefOverLimit || (mode === 'revise' && codeOverLimit)) return;
    if (!brief) { toast.error('Write the musical description first'); return; }
    setWriteError('');
    setWriting(mode);
    const res = await writeMusicCode({
      ...(description.trim() ? { description: description.trim() } : {}),
      lyrics: lyrics.trim() || undefined,
      ...(scene.trim() ? { scene } : {}),
      ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
      guidance: instructions || undefined,
      ...(audioReference ? { audioReference } : {}),
      ...(mode === 'revise' && code.trim() ? { current: code } : {}),
      ...(mode === 'revise' && language === 'synth' && originalError ? { compileError: originalError } : {}),
      language,
      providerId: providerId || undefined,
      model: model || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => {
      if (mountedRef.current) setWriteError(err?.message || 'Could not write the music code.');
      return null;
    });
    if (!mountedRef.current) return;
    setWriting(null);
    if (!res) return;
    if (typeof res.code !== 'string' || !res.code.trim()) {
      setWriteError('The model returned no code. Try Write again.');
      return;
    }
    if (res.exceedsEditorLimit || isTextOverLimit(res.code, MUSIC_CODE_MAX)) {
      setDownloadableSource({ code: res.code, language });
      return;
    }
    setDownloadableSource(null);
    if (synthStudio && hasCode) score.audition(mode, res.code);
    else replaceCode(res.code);
  };

  const songSeconds = language === 'synth' ? scorePlayback?.score?.seconds : null;
  useEffect(() => {
    if (lengthTypedRef.current || !(songSeconds > 0)) return;
    setLengthInput(String(Math.ceil(songSeconds)));
  }, [songSeconds]);
  const canSaveTo = !!trackId || !!resolveTrackId;
  const languagePicker = studio ? (
    <div className="relative flex items-center gap-2">
      <select
        aria-label="Code language"
        value={language}
        onChange={(event) => switchLanguage(event.target.value)}
        disabled={locked}
        className="min-h-[40px] min-w-0 rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
      >
        {Object.entries(LANGUAGES).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <CodeSongLibrary
        demos={LIBRARY_DEMOS}
        languages={LANGUAGE_LABELS}
        onPick={loadLibrarySong}
        onNew={startNewTrack}
        current={loadedTitle}
        disabled={locked}
      />
      {songLink}
    </div>
  ) : (
    <div role="group" aria-label="Code language" className="flex gap-2">
      {Object.entries(LANGUAGES).map(([id, { label }]) => (
        <button
          key={id}
          type="button"
          aria-pressed={language === id}
          onClick={() => switchLanguage(id)}
          disabled={locked}
          className={language === id ? PRIMARY_BTN : GHOST_BTN}
        >
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
  const guidanceField = (
    <label htmlFor="music-code-guidance" className="block">
      <span className={LABEL_CLASS}>Code guidance (optional)</span>
      <input
        id="music-code-guidance"
        value={guidance}
        onChange={(event) => setGuidance(event.target.value)}
        disabled={disabled}
        maxLength={4000}
        placeholder={hasCode ? 'Double the hats and add a filter sweep on the bass…' : 'Four-on-the-floor, a supersaw lead, 124 BPM…'}
        className={FIELD_CLASS}
      />
    </label>
  );
  const lengthField = (
    <>
      {fixedLengthSec ? (
        <p className="self-end pb-2 text-xs text-gray-500">{fixedLengthSec}s, the film&apos;s length</p>
      ) : (
        <label htmlFor="music-code-length" className="block">
          <span className={LABEL_CLASS}>{serverRendered ? 'Render length (sec)' : 'Take length (sec)'}</span>
          <input
            id="music-code-length"
            type="number"
            min={isScoreEngine ? 1 : TAKE_SEC.MIN}
            max={isScoreEngine ? undefined : TAKE_SEC.MAX}
            value={lengthInput}
            onChange={(event) => {
              lengthTypedRef.current = true;
              setLengthInput(event.target.value);
            }}
            disabled={locked}
            className={`${FIELD_CLASS} sm:w-28`}
          />
        </label>
      )}
    </>
  );
  const writeButtons = (
    <WriteButtons write={write} writing={writing} hasCode={hasCode} constrained={constrained} canRevise={canRevise}
      hasAudioReference={!!audioReference} codeOverLimit={codeOverLimit} disabled={locked || briefOverLimit || !brief || filmTooLong || instructions.length > 4000} />
  );
  const recoverLastRun = async () => {
    setRecovering(true);
    try {
      const history = await getRuns(20, 0, 'music-code', { silent: true });
      const latest = history.runs?.find((run) => run.success === true && run.id);
      if (!latest) { toast.error('No completed music-code run was found.'); return; }
      const output = await getRunOutput(encodeURIComponent(latest.id), { silent: true });
      if (!mountedRef.current) return;
      if (!output?.trim()) { toast.error('The latest completed run has no saved output.'); return; }
      downloadBlob(output, 'latest-music-code-run.txt', 'text/plain');
      if (latest.outputTruncated) toast.error('The saved run output was truncated by the provider.');
    } catch (err) {
      if (mountedRef.current) toast.error(err?.message || 'Could not recover the music-code run.');
    } finally {
      if (mountedRef.current) setRecovering(false);
    }
  };

  const writeFeedback = (
    <>
      {writeError && <p role="alert" className="text-sm text-port-error">{writeError}</p>}
      {downloadableSource && (
        <div className="space-y-1">
          <p role="status" className="text-sm text-port-text-muted">
            The full result exceeds the editor’s {formatCount(MUSIC_CODE_MAX)}-character limit.
            The editor is unchanged. Download the source to keep working on it.
          </p>
          <button type="button" className={GHOST_BTN}
            onClick={() => downloadBlob(downloadableSource.code,
              downloadableSource.language === 'supercollider' ? 'generated-track.scd' : 'generated-track.js', 'text/plain')}>
            <Download className="h-4 w-4" />
            <span>Download generated source</span>
          </button>
        </div>
      )}
    </>
  );
  const sentInput = (
    <InputPreviews description={description} lyrics={lyrics} scene={scene} language={language} fixedLengthSec={fixedLengthSec}
      score={score} synthStudio={synthStudio} code={code} enabled={!!brief && !filmTooLong} audioReference={audioReference} />
  );
  // The studio keeps the AI in one compact block above the code; the panel spreads it over the top.
  const aiBlock = studio ? (
    <div className="space-y-2">
      {typeof briefField === 'function' ? briefField({ hasCode, locked, serverRendered }) : briefField}
      {synthStudio && <SynthAudioReference key={referenceKey} summary={audioReference} onChange={setReferenceSummary} disabled={locked} />}
      {synthStudio && guidanceField}
      {synthStudio && <Composer score={score} busy={busy} disabled={disabled} code={code}
        writing={writing} brief={brief} filmTooLong={filmTooLong} write={write} />}
      <div className="flex flex-wrap items-center gap-2">
        {writeButtons}
        <div className="min-w-0">{providerPicker}</div>
      </div>
      {writeFeedback}
      <button type="button" className={GHOST_BTN} onClick={recoverLastRun} disabled={locked || recovering}>
        <Download className="h-4 w-4" />
        <span>{recovering ? 'Recovering…' : 'Download latest completed music-code run'}</span>
      </button>
      {sentInput}
    </div>
  ) : (
    <>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        {guidanceField}
        {lengthField}
      </div>
      <div className="rounded border border-port-border bg-port-bg/60 p-3">
        <span className={LABEL_CLASS}>AI provider</span>
        {providerPicker}
      </div>
      {writeButtons}
      {writeFeedback}
      {sentInput}
    </>
  );

  const saveButton = (
    <SaveTake isScoreEngine={isScoreEngine} score={score} frame={frame} code={code}
      take={take} disabled={locked || !canSaveTo} recordedSec={recordedSec} takeSec={takeSec} />
  );

  return (
    <div className={studio ? 'space-y-2' : 'space-y-4'}>
      {!studio && <p className="text-sm text-gray-400">
        {serverRendered
          ? <>No audio model: the AI writes the piece as <a href={lang.docsUrl} target="_blank" rel="noreferrer" className="text-port-accent hover:underline">{lang.label}</a> code, and PortOS renders it offline in a contained runtime. Edit the code freely, preview the render, then save it as a take.</>
          : isScoreEngine
            ? <>Write a {lang.label} song module with named parts. PortOS compiles it in a network-blocked sandbox and plays it with its own built-in synth engine: no samples, nothing to install.</>
            : <>No audio model: the AI writes the piece as <a href={lang.docsUrl} target="_blank" rel="noreferrer" className="text-port-accent hover:underline">{lang.label}</a> code, and your browser plays it in a sandboxed player. Edit the code freely, then save a recording of it as a take.{language === 'strudel' && <> Built-in sounds: oscillators, noises, <code>sbd</code>, and local hits <code>bd</code>, <code>sd</code>, <code>hh</code>, <code>oh</code>, <code>pluck</code> (<code>samples(...)</code>, URLs, and other sample names are blocked).</>}</>}
      </p>}

      {!studio && languagePicker}

      {!studio && aiBlock}

      {filmTooLong && (
        <p role="alert" className="text-xs text-port-warning">
          The film is {fixedLengthSec}s; coded audio renders at most {TAKE_SEC.MAX}s. Use a music model for this film, or shorten it.
        </p>
      )}

      <div className="@container">
      {synthStudio && <div className="mb-2 flex flex-wrap gap-2">
        <button type="button" className={GHOST_BTN} aria-expanded={!visual} aria-controls="music-code-editor"
          onClick={() => setCollapsed(!collapsed)}>{visual ? 'Show code editor' : 'Collapse code editor'}</button>
        {visual && <span className="self-center text-xs">Select a lane name to edit its sound and notes.</span>}
        {scorePlayback?.error?.includes('original sample') && <ImportSample onReady={() => { toast.success('Sample linked. Press Play to retry.'); }} />}
      </div>}
      <div className={visual ? 'grid grid-cols-1 gap-3 [&_[data-deck=transport]]:order-first [&_[data-deck=lanes]]:order-first' : 'grid gap-3 @4xl:grid-cols-2 @4xl:items-start'}>
      <div className={`order-2 min-w-0 space-y-3 @4xl:order-none ${isScoreEngine && !visual ? '@4xl:row-span-4' : ''}`}>
      {studio && languagePicker}
      {synthStudio ? (
        <ScoreTools focus={focus} onFocusLane={onFocusLane} score={score} code={code} starter={starter} disabled={locked} loadLibrarySong={loadLibrarySong}>
          {aiBlock}
        </ScoreTools>
      ) : studio && aiBlock}
      <div hidden={visual}>
        <label htmlFor="music-code-editor" className={studio ? 'sr-only' : LABEL_CLASS}>{lang.label} code</label>
        <StudioEditor
          editorRef={editorRef}
          id="music-code-editor"
          value={shown}
          onChange={(event) => replaceCode(event.target.value, { typing: true })}
          onKeyDown={frame.handleEditorKeyDown}
          onBlur={() => { rememberCode(code); refreshScore(); }}
          disabled={locked}
          maxLength={MUSIC_CODE_MAX}
          placeholder={lang.placeholder}
          tall={studio}
          laneNames={laneNames}
          meter={isScoreEngine ? scorePlayback?.controls?.trackPeaks : null}
          playing={isScoreEngine && !!scorePlayback?.playing}
        />
      </div>

      <LayerGains frame={frame} disabled={locked} />

      {frame.frameError && (
        <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-3 py-2 font-mono text-xs text-port-error">
          {frame.frameError}
        </p>
      )}

      {isScoreEngine && (
        <ScoreStage
          key={`${language}-${songKey}`}
          refreshKey={scoreRefresh}
          revision={variation?.active ? variation : null}
          code={shown}
          disabled={disabled}
          onErrorLine={(message) => { setCollapsed(false); selectErrorLine(editorRef.current, message); }}
          onPlayback={setScorePlayback}
        />
      )}
      </div>

      {serverRendered ? (
        <div className="min-w-0 space-y-3">
        {studio && <div className="max-w-40">{lengthField}</div>}
        <SuperColliderStage
          code={code}
          durationSec={takeLength}
          seed={loadedSongRef.current?.code === code ? loadedSongRef.current.seed : undefined}
          allowParts={studio}
          trackId={trackId}
          resolveTrackId={resolveTrackId ? ensureTrackId : null}
          description={description}
          title={title}
          disabled={disabled || take.saveBlocked || !!writing}
          onRendered={onRendered}
        />
        </div>
      ) : isScoreEngine ? (
        <ScoreTransport trackId={trackId || createdTrackRef.current} onGuide={(text) => {
          const next = [guidance, text].filter(Boolean).join(' ');
          if (next.length > 4000) { toast.error('Shorten guidance before adding measurements.'); return; }
          setGuidance(next);
          toast.success('Measurements added. Review guidance before revising.');
        }} visual={visual} onFocusLane={onFocusLane} score={score} studio={studio} code={code} editorRef={editorRef} busy={busy} disabled={disabled}
          lengthField={lengthField} loadDemoSong={loadDemoSong} saveButton={saveButton} takeLength={takeLength} />
      ) : (
        <FrameTransport frame={frame} language={language} lang={lang} hasCode={hasCode} savePhase={savePhase}
          studio={studio} lengthField={lengthField} saveButton={saveButton} takeLength={takeLength} />
      )}
      </div>
      </div>
    </div>
  );
}
