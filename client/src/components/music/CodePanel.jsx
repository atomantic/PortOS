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
import { Code2, Loader2, Music, Save, Wand2 } from '../icons';
import { ComposerOptions, Audition } from './studio/ComposerOptions';
import { mixSource } from './studio/studioMix';
import FavoritePhrases from './studio/FavoritePhrases';
import SectionEditor from './studio/SectionEditor';
import { scoreStarter } from './studio/scoreStarters';
import StudioRoll from './studio/StudioRoll';
import StemAndAnalysis from './studio/StemAndAnalysis';
import { composerGuidance } from './studio/composer';
import CodeSongLibrary from './studio/CodeSongLibrary';
import toast from '../ui/Toast';
import ModelInputPreview from '../media/ModelInputPreview';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { clamp, formatCount, formatTimecode } from '../../lib/formatters';
import SuperColliderStage from './SuperColliderStage';
import { findStudioSections } from './studio/studioCode';
import StudioDeck from './studio/StudioDeck';
import { writeTrackWindows } from './studio/trackWindows';
import StudioEditor from './studio/StudioEditor';
import { createFrameMeter } from './studio/frameMeter';
import ScoreStage, { SYNTH_STAGE_ENGINE } from './ScoreStage';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import { previewMusicCode, writeMusicCode } from '../../services/apiMusic.js';
import { renderTrackCode } from '../../services/apiTracks.js';
import {
  CODE_FRAME_SOURCE, STRUDEL_VERSION, TONE_VERSION, buildStrudelFrameDoc, buildToneFrameDoc,
} from './strudelFrame';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';
import { SYNTH_VERSION } from './synthFrame';
import { SONG_SYNTH_DEMOS, SONG_SYNTH_TEMPLATE } from '../../../../server/lib/songSynth/songSynthDemo.js';
import { showBoardUndoToast } from '../musicVideo/BoardUndoToast';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';
import { CODE_PALETTE_NAMES, buildCodePalette } from './codePalette';
import {
  DEFAULT_LAYER_GAIN, LAYER_GAIN_MAX, LAYER_GAIN_MIN, LAYER_GAIN_STEP,
  NON_SIMPLE_STACK_MESSAGE, formatLayerGain, parseStrudelLayers, setStrudelLayerGain,
} from './codeLayers';

const CODE_KEY = 'portos.musicDesigner.strudelCode';
const NO_DIRECTION = { pass: '', values: {}, locked: [], target: '', scopeLoop: false };
// Recording length. At 120s a 48 kHz stereo WAV is ~23 MB, under the 50 MB
// music upload cap.
const TAKE_SEC = { MIN: 4, MAX: 120, DEFAULT: 30 };
// Pause after the last keystroke before live-updating a playing Strudel song.
const LIVE_UPDATE_DELAY_MS = 400;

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
  const lineNumber = extractErrorLine(message);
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
  // iframe (ScoreStage) and played by songSynthEngine.js in an AudioWorklet. Every sound is
  // synthesized, so there is nothing to install.
  synth: {
    label: 'PortOS Synth',
    docsUrl: null,
    version: SYNTH_VERSION,
    frameDoc: null,
    scoreEngine: true,
    stageEngine: SYNTH_STAGE_ENGINE,
    demo: SONG_SYNTH_DEMOS[0],
    // Further demos, each with its own button beside the first.
    moreDemos: SONG_SYNTH_DEMOS.slice(1),
    placeholder: 'const kick = sound("kick*4");\nconst bass = note("c2 ~ g1 ~").sound("sawtooth").lpf(500).gain(0.8).duck(0.6);\nconst keys = chord("<Cm7 Abmaj7>").voicing().sound("supersaw").gain(0.3).room(0.3);\n\nexport default song(\n  { title: "Eight bars", bpm: 104, bars: 8 },\n  { kick, bass, keys },\n);',
  },
};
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

export default function CodePanel({
  trackId, disabled = false, description = '', lyrics = '', title = '',
  providerId, model, effort, providerPicker, onRendered,
  scene = '', fixedLengthSec = null, draftKey = null, resolveTrackId = null,
  initialLanguage = null, defaultLanguage = null, loadDemo = false, onDemoLoaded = null, onLanguageChange = null,
  storageKey = CODE_KEY, layout = 'panel', starter = null, briefField = null, briefOverLimit = false, onSongLoaded = null,
  remixSong = null, onRemixLoaded = null,
}) {
  // 'studio' is the full-width Code tab: the AI row sits above the code, the song
  // library replaces the demo buttons and the explanatory copy is dropped.
  const studio = layout === 'studio';
  const [loadedTitle, setLoadedTitle] = useState('');
  const loadedSongRef = useRef(null);
  // Bumped when the code changes by something other than typing (blur, an AI
  // edit, a loaded song), so the score stage recompiles and the lanes follow.
  const [scoreRefresh, setScoreRefresh] = useState(0);
  const refreshScore = () => setScoreRefresh((count) => count + 1);
  const mountedRef = useMounted();
  const frameRef = useRef(null);
  const editorRef = useRef(null);
  const updateTimerRef = useRef(null);
  const lastSentCodeRef = useRef(null);
  const undoSnapshotRef = useRef(null);
  const draftGainsRef = useRef({});
  const draftId = draftKey || trackId;
  const initialStored = useMemo(() => readStoredCode(draftId, initialLanguage, defaultLanguage, storageKey), [draftId]);
  const [code, setCode] = useState(initialStored.code);
  const [language, setLanguage] = useState(initialStored.language);
  const [draftGains, setDraftGains] = useState({});
  const [direction, setDirection] = useState(NO_DIRECTION);
  const [loop, setLoop] = useState(null);
  const [variation, setVariation] = useState(null);
  const [history, setHistory] = useState([]);
  const [songKey, setSongKey] = useState(0);
  const resetSong = () => {
    setDirection(NO_DIRECTION);
    setHistory([]);
    setVariation(null);
    setLoop(null);
    setSongKey((key) => key + 1);
  };
  const synthStudio = studio && language === 'synth';
  const shown = variation?.active ? variation.code : code;
  const [guidance, setGuidance] = useState('');
  // Raw field text, clamped only when used (same as the waveform panel).
  const [lengthInput, setLengthInput] = useState(String(TAKE_SEC.DEFAULT));
  // Until the length field is typed in, a score song's take is as long as the song.
  const lengthTypedRef = useRef(false);
  const [writing, setWriting] = useState(null); // 'fresh' | 'revise' | null
  const [frameReady, setFrameReady] = useState(false);
  const [frameState, setFrameState] = useState('stopped'); // 'stopped' | 'playing' | 'recording' | 'blocked'
  const [frameError, setFrameError] = useState('');
  const [paletteWarning, setPaletteWarning] = useState('');
  const languageRef = useRef(language);
  languageRef.current = language;
  // null → not saving; 'recording' → the frame is capturing; 'uploading' → sending the WAV.
  const [savePhase, setSavePhase] = useState(null);
  const [recordedSec, setRecordedSec] = useState(0);
  const [takeSec, setTakeSec] = useState(TAKE_SEC.DEFAULT);
  const [scorePlayback, setScorePlayback] = useState(null);
  // Spectrum, clock and waveform lane of the sandboxed player, fed by its meter reports.
  const frameMeterRef = useRef(null);
  if (!frameMeterRef.current) frameMeterRef.current = createFrameMeter();
  const frameStateRef = useRef('stopped');
  const takeLengthRef = useRef(TAKE_SEC.DEFAULT);
  const frameActionsRef = useRef({});
  const frameControlsRef = useRef(null);
  if (!frameControlsRef.current) {
    frameControlsRef.current = {
      start: () => frameActionsRef.current.play?.(),
      stop: () => frameActionsRef.current.stop?.(),
      position: () => (frameStateRef.current === 'stopped' ? 0 : frameMeterRef.current.position()),
      loops: () => frameMeterRef.current.loops(),
      analyser: () => frameMeterRef.current.analyser,
    };
  }
  const saveContextRef = useRef({});
  const recordingIdRef = useRef(0);
  const pendingRecordingRef = useRef(null);
  // The track resolveTrackId created, held across re-renders until the parent passes it down.
  const createdTrackRef = useRef(null);
  saveContextRef.current = { trackId: trackId || createdTrackRef.current, description, title, onRendered };
  const codeOverLimit = isTextOverLimit(code, MUSIC_CODE_MAX);
  const brief = description.trim() || scene.trim();
  const filmTooLong = !!fixedLengthSec && fixedLengthSec > TAKE_SEC.MAX;
  const busy = !!writing || !!savePhase || !!variation;
  const originalError = variation ? variation.originalError : scorePlayback?.error;
  const scope = variation?.scope ?? { ...direction, range: direction.scopeLoop ? loop : null };
  const constrained = synthStudio && !!(scope.range || scope.target || scope.locked.length);
  const instructions = [guidance.trim(), synthStudio && composerGuidance(scope)].filter(Boolean).join('\n');
  const canRevise = !constrained || (scorePlayback?.source === code && !scorePlayback.error && !!scorePlayback.engineScore);
  const applyStudio = (next) => {
    if (next.length > MUSIC_CODE_MAX) toast.error(`Studio edits exceed the ${formatCount(MUSIC_CODE_MAX)} character limit.`);
    else if (next !== code) replaceSong(next);
  };
  const replaceSong = (next) => {
    if (code.trim()) setHistory((prior) => [code, ...prior].slice(0, 12));
    setCode(next);
    setVariation(null);
    rememberCode(next);
    refreshScore();
  };

  const post = (msg) => frameRef.current?.contentWindow?.postMessage(msg, '*');
  const cancelPendingUpdate = () => {
    if (updateTimerRef.current !== null) {
      clearTimeout(updateTimerRef.current);
      updateTimerRef.current = null;
    }
  };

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

  // Everything the frame says arrives here. Only messages from OUR frame's
  // window with the protocol tag count; anything else on the page is ignored.
  useEffect(() => {
    const onMessage = (event) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== CODE_FRAME_SOURCE) return;
      if (msg.type === 'ready') {
        setFrameReady(true);
        if (languageRef.current === 'strudel') {
          try {
            const sounds = buildCodePalette();
            const buffers = CODE_PALETTE_NAMES.map((name) => {
              const buf = sounds?.[name];
              if (!(buf instanceof ArrayBuffer) || buf.byteLength <= 44) {
                throw new Error(`Invalid palette buffer: ${name}`);
              }
              return buf;
            });
            setPaletteWarning('');
            frameRef.current?.contentWindow?.postMessage({ type: 'palette', sounds }, '*', buffers);
          } catch {
            setPaletteWarning('Local drum and pluck sounds could not be built; built-in synths still work.');
          }
        }
      } else if (msg.type === 'warning') setPaletteWarning(String(msg.message || ''));
      else if (msg.type === 'state') {
        if (msg.state === 'playing') {
          if (lastSentCodeRef.current === null) lastSentCodeRef.current = editorRef.current?.value ?? '';
          setFrameError('');
        } else {
          lastSentCodeRef.current = null;
        }
        if (msg.state !== 'stopped' && frameStateRef.current === 'stopped') frameMeterRef.current.reset(takeLengthRef.current);
        frameStateRef.current = msg.state;
        setFrameState(msg.state);
      } else if (msg.type === 'meter') {
        if (frameStateRef.current !== 'stopped') frameMeterRef.current.accept(msg);
      } else if (msg.type === 'progress') setRecordedSec(Number(msg.seconds) || 0);
      else if (msg.type === 'error') {
        pendingRecordingRef.current = null;
        const message = String(msg.message || 'The code failed to run');
        setFrameError(message);
        selectErrorLine(editorRef.current, message);
        setSavePhase((phase) => (phase === 'recording' ? null : phase));
      } else if (msg.type === 'recorded' && msg.wav instanceof ArrayBuffer) {
        const pending = pendingRecordingRef.current;
        // The sandbox runs generated code, so only a pending Save grants a write.
        if (!pending || pending.recordingId !== msg.recordingId) return;
        pendingRecordingRef.current = null;
        if (pending.trackId !== saveContextRef.current.trackId) {
          setSavePhase(null);
          return;
        }
        uploadTake(pending.trackId, msg.wav, Number(msg.durationSec) || 0, {
          codeLanguage: pending.language,
          codeSource: pending.code,
          runtimeVersion: LANGUAGES[pending.language]?.version,
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // Subscribed once; uploadTake reads the latest props through saveContextRef.
  }, []);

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

  // Local-only UI debounce: while Strudel is playing (and not recording), push
  // edits to the frame after 400ms of inactivity so half-typed tokens don't swap.
  useEffect(() => {
    cancelPendingUpdate();
    if (language !== 'strudel' || frameState !== 'playing' || savePhase) return undefined;
    if (code === lastSentCodeRef.current) return undefined;
    updateTimerRef.current = setTimeout(() => {
      updateTimerRef.current = null;
      lastSentCodeRef.current = code;
      post({ type: 'update', code });
    }, LIVE_UPDATE_DELAY_MS);
    return cancelPendingUpdate;
  }, [code, frameState, language, savePhase]);

  // Switching languages invalidates the code in the box (it's the wrong
  // dialect for the new frame), so clear it and remount the player fresh.
  const switchLanguage = (next, notify = true) => {
    if (next === languageRef.current || busy) return;
    cancelPendingUpdate();
    lastSentCodeRef.current = null;
    undoSnapshotRef.current = null;
    draftGainsRef.current = {};
    setDraftGains({});
    resetSong();
    setLanguage(next);
    setCode('');
    setFrameError('');
    setPaletteWarning('');
    setFrameReady(false);
    setFrameState('stopped');
    rememberCode('', next);
    if (notify) onLanguageChange?.(next);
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
    if (language !== target) switchLanguage(target, notify);
    undoSnapshotRef.current = null;
    resetSong();
    setFrameError('');
    setCode(demo.song);
    rememberCode(demo.song, target);
    refreshScore();
    const kept = previous?.code?.trim() && (previous.code !== demo.song || previous.language !== target) ? previous : null;
    showBoardUndoToast(demo.toast || `Loaded "${demo.title}". Press Play to hear it.`, kept && (async () => {
      if (languageRef.current !== kept.language) switchLanguage(kept.language);
      resetSong();
      setFrameError('');
      setCode(kept.code);
      rememberCode(kept.code, kept.language);
      refreshScore();
      onUndo?.();
      return true;
    }), !!kept);
  };

  // A song picked in the library, a demo or a saved take, loads the same way. The
  // parent learns which saved track it came from, so the next take joins that track.
  const loadLibrarySong = (song, toast = '', notify = true) => {
    const target = currentLanguage(song.language);
    if (!LANGUAGES[target]) return;
    createdTrackRef.current = null;
    lengthTypedRef.current = false;
    // Undo puts the earlier code back, so it also puts back which song that code was.
    const earlier = loadedSongRef.current;
    const loaded = { title: song.title, trackId: song.trackId || null };
    const remember = (which) => {
      loadedSongRef.current = which;
      setLoadedTitle(which?.title || '');
      onSongLoaded?.(which);
    };
    loadDemoSong(target, undefined, { title: song.title, song: song.code, toast }, () => remember(earlier), notify);
    remember(loaded);
    return target;
  };

  useEffect(() => {
    if (!remixSong || busy) return;
    const target = loadLibrarySong(remixSong, '', false);
    if (target) onRemixLoaded?.(target);
  }, [remixSong, busy]);
  // A new track is the starter template, untitled and on no saved track, so its first take makes one.
  const startNewTrack = () => loadLibrarySong({ title: '', language: 'synth', code: SONG_SYNTH_TEMPLATE }, 'Started a new track. Press Play to hear it.');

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
    setWriting(mode);
    const res = await writeMusicCode({
      ...(description.trim() ? { description: description.trim() } : {}),
      lyrics: lyrics.trim() || undefined,
      ...(scene.trim() ? { scene } : {}),
      ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
      guidance: instructions || undefined,
      ...(mode === 'revise' && code.trim() ? { current: code } : {}),
      ...(mode === 'revise' && LANGUAGES[language].scoreEngine && originalError ? { compileError: originalError } : {}),
      language,
      providerId: providerId || undefined,
      model: model || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => { toast.error(err?.message || 'Could not write the music code'); return null; });
    if (!mountedRef.current) return;
    setWriting(null);
    if (!res?.code) return;
    if (synthStudio && code.trim()) {
      const alternates = [...(variation?.alternates ?? []), res.code];
      setVariation({
        ...scope, scope, mode, originalError, alternates, index: alternates.length - 1,
        code: res.code, original: variation ? variation.original : scorePlayback?.source === code ? scorePlayback.engineScore : null, active: true,
      });
      refreshScore();
      return;
    }
    undoSnapshotRef.current = null;
    draftGainsRef.current = {};
    setDraftGains({});
    setCode(res.code);
    setFrameError('');
    rememberCode(res.code);
    refreshScore();
  };

  const play = () => {
    cancelPendingUpdate();
    lastSentCodeRef.current = code;
    setFrameError('');
    post({ type: 'play', code });
  };
  // Stop also cancels a recording (or one waiting on the audio unlock).
  const stop = () => {
    cancelPendingUpdate();
    lastSentCodeRef.current = null;
    pendingRecordingRef.current = null;
    post({ type: 'stop' });
    setSavePhase((phase) => (phase === 'recording' ? null : phase));
  };

  // A soundtrack's track is created on the first save, so viewing never makes one.
  const ensureTrackId = async () => {
    if (trackId || createdTrackRef.current) return trackId || createdTrackRef.current;
    const id = await resolveTrackId?.().catch((err) => { toast.error(err?.message || 'Could not create the soundtrack track'); return null; });
    if (id) {
      createdTrackRef.current = id;
      saveContextRef.current = { ...saveContextRef.current, trackId: id };
    }
    return id || null;
  };

  const save = async () => {
    if (codeOverLimit || briefOverLimit || !code.trim() || filmTooLong || pendingRecordingRef.current) return;
    cancelPendingUpdate();
    // Short-circuits so a known track records in the same tick as the tap.
    const targetTrackId = trackId || createdTrackRef.current || await ensureTrackId();
    if (!targetTrackId || !mountedRef.current || pendingRecordingRef.current
      || targetTrackId !== saveContextRef.current.trackId) return;
    const recordingId = ++recordingIdRef.current;
    // The code and language ride along so the take records what was playing.
    pendingRecordingRef.current = { recordingId, trackId: targetTrackId, code, language };
    const seconds = fixedLengthSec || clamp(Number(lengthInput) || TAKE_SEC.DEFAULT, TAKE_SEC.MIN, TAKE_SEC.MAX);
    setTakeSec(seconds);
    setFrameError('');
    setRecordedSec(0);
    setSavePhase('recording');
    post({ type: 'record', code, seconds, recordingId });
  };

  // A score language saves from the page's player, not the compile iframe. The source stored
  // on the take is the last accepted module, so a broken edit is never saved.
  const saveScoreTake = async () => {
    if (codeOverLimit || briefOverLimit) return;
    const playback = scorePlayback;
    if (!playback?.score || playback.error || !playback.source?.trim() || filmTooLong) {
      if (!playback?.score || !playback?.source?.trim()) toast.error('Play the song before saving a take.');
      else if (playback.error) toast.error('Fix the compile error before saving. The broken edit is not recorded.');
      return;
    }
    const source = mixSource(playback.source, playback.controls.mix(), playback.score.tracks);
    if (source.length > MUSIC_CODE_MAX) {
      toast.error(`Shorten the source to fit the mix in the ${formatCount(MUSIC_CODE_MAX)} character limit.`);
      return;
    }
    // An untouched length field shows the song's length rounded up; the take itself is the
    // exact length, because rendering past the end would wrap into the opening bars.
    const songLength = Number(playback.score.seconds);
    const typedLength = clamp(Number(lengthInput) || TAKE_SEC.DEFAULT, TAKE_SEC.MIN, TAKE_SEC.MAX);
    const seconds = fixedLengthSec
      || (!lengthTypedRef.current && songLength > 0 ? clamp(songLength, TAKE_SEC.MIN, TAKE_SEC.MAX) : typedLength);
    setTakeSec(seconds);
    setRecordedSec(0);
    setSavePhase('recording');
    // Capture the player in the same turn as mixSource. Resolving a new
    // track first would let fader changes reach only the WAV.
    const wav = await playback.controls.record(seconds, (sec) => {
      if (mountedRef.current) setRecordedSec(sec);
    }).catch((err) => {
      toast.error(err?.message || `Could not record the ${LANGUAGES[language].label} take`);
      return null;
    });
    if (!mountedRef.current) return;
    if (!(wav instanceof ArrayBuffer)) {
      setSavePhase(null);
      return;
    }
    const targetTrackId = trackId || createdTrackRef.current || await ensureTrackId();
    if (!mountedRef.current) return;
    if (!targetTrackId || targetTrackId !== saveContextRef.current.trackId) {
      setSavePhase(null);
      return;
    }
    const score = playback.score;
    await uploadTake(targetTrackId, wav, seconds, {
      codeLanguage: language,
      codeSource: source,
      runtimeVersion: LANGUAGES[language].version,
      ...(Number.isInteger(score.seed) ? { seed: score.seed } : {}),
      ...(Number.isFinite(score.bpm) ? { tempoBpm: Math.round(score.bpm) } : {}),
    });
  };

  const hasCode = !!code.trim();
  const playing = frameState === 'playing';
  const lang = LANGUAGES[language];
  const laneNames = LANGUAGES[language].scoreEngine && scorePlayback?.score?.tracks
    ? scorePlayback.score.tracks.map((track) => track?.name ?? '')
    : null;
  // Lane drags rewrite one track's `.during("…")`; a track whose code has no certain place for it is not draggable.
  const scoreTrack = (name) => scorePlayback?.score?.tracks?.find((track) => track?.name === name);
  const trackWindowsCode = (name, next) => {
    const track = scoreTrack(name);
    return track?.windows ? writeTrackWindows(code, name, track.windows, next, scorePlayback.score.bars) : null;
  };
  const canEditWindows = (name) => !disabled && !busy && trackWindowsCode(name, scoreTrack(name)?.windows) !== null;
  const editWindows = (name, next) => {
    const updated = trackWindowsCode(name, next);
    if (updated === null || updated === code) return;
    setCode(updated);
    rememberCode(updated);
    refreshScore();
  };
  const serverRendered = !!lang.serverRendered;
  const isScoreEngine = !!lang.scoreEngine;
  const parsedLayers = useMemo(
    () => (language === 'strudel' ? parseStrudelLayers(code) : null),
    [code, language],
  );

  const handleEditorChange = (event) => {
    undoSnapshotRef.current = null;
    draftGainsRef.current = {};
    setDraftGains({});
    setCode(event.target.value);
  };

  const handleEditorKeyDown = (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
      && event.key.toLowerCase() === 'z' && undoSnapshotRef.current !== null) {
      event.preventDefault();
      const previous = undoSnapshotRef.current;
      undoSnapshotRef.current = null;
      draftGainsRef.current = {};
      setDraftGains({});
      setCode(previous);
      rememberCode(previous);
    }
  };

  const handleLayerSliderChange = (layerIndex, rawValue) => {
    const next = Number(rawValue);
    if (!Number.isFinite(next)) return;
    const updated = { ...draftGainsRef.current, [layerIndex]: next };
    draftGainsRef.current = updated;
    setDraftGains(updated);
  };

  const commitLayerGain = (layerIndex, explicitValue) => {
    if (!(layerIndex in draftGainsRef.current)) return;
    const targetGain = explicitValue ?? draftGainsRef.current[layerIndex];
    const remaining = { ...draftGainsRef.current };
    delete remaining[layerIndex];
    draftGainsRef.current = remaining;
    setDraftGains(remaining);

    const nextCode = setStrudelLayerGain(code, layerIndex, targetGain);
    if (nextCode === code) return;
    undoSnapshotRef.current = code;
    setCode(nextCode);
    rememberCode(nextCode);
    if (frameState === 'playing' && !savePhase) {
      cancelPendingUpdate();
      lastSentCodeRef.current = nextCode;
      setFrameError('');
      post({ type: 'play', code: nextCode });
    }
  };

  const handleLayerSliderKeyUp = (layerIndex, event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      commitLayerGain(layerIndex, Number(event.currentTarget.value));
    }
  };
  const songSeconds = LANGUAGES[language].scoreEngine ? scorePlayback?.score?.seconds : null;
  useEffect(() => {
    if (lengthTypedRef.current || !(songSeconds > 0)) return;
    setLengthInput(String(clamp(Math.ceil(songSeconds), TAKE_SEC.MIN, TAKE_SEC.MAX)));
  }, [songSeconds]);
  const takeLength = fixedLengthSec || clamp(Number(lengthInput) || TAKE_SEC.DEFAULT, TAKE_SEC.MIN, TAKE_SEC.MAX);
  takeLengthRef.current = takeLength;
  frameStateRef.current = frameState;
  frameActionsRef.current = { play, stop };
  const frameTimeline = useMemo(
    () => ({ seconds: takeLength, lanes: [{ name: 'mix', peaks: frameMeterRef.current.peaks, live: true }] }),
    [takeLength],
  );
  const canSaveTo = !!trackId || !!resolveTrackId;
  const freshBody = {
    description: description.trim(), lyrics: lyrics.trim(), scene, guidance: instructions, language,
    ...(fixedLengthSec ? { durationSec: fixedLengthSec } : {}),
  };
  const separateInputs = synthStudio && !!code.trim();
  const freshPreview = useModelInputPreview(previewMusicCode, freshBody, { enabled: separateInputs && !!brief && !constrained && !filmTooLong });
  const sentPreview = useModelInputPreview(previewMusicCode, {
    ...freshBody,
    ...(separateInputs ? { current: code } : {}),
    ...(lang.scoreEngine && code.trim() && originalError ? { compileError: originalError } : {}),
  }, { enabled: !!brief && !filmTooLong });

  const languagePicker = studio ? (
        <div className="relative flex items-center gap-2">
          <select
            aria-label="Code language"
            value={language}
            onChange={(event) => switchLanguage(event.target.value)}
            disabled={disabled || busy}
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
            disabled={disabled || busy}
          />
        </div>
      ) : (
        <div role="group" aria-label="Code language" className="flex gap-2">
          {Object.entries(LANGUAGES).map(([id, { label }]) => (
            <button
              key={id}
              type="button"
              aria-pressed={language === id}
              onClick={() => switchLanguage(id)}
              disabled={disabled || busy}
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
                  min={TAKE_SEC.MIN}
                  max={TAKE_SEC.MAX}
                  value={lengthInput}
                  onChange={(event) => {
                    lengthTypedRef.current = true;
                    setLengthInput(event.target.value);
                  }}
                  disabled={disabled || busy}
                  className={`${FIELD_CLASS} sm:w-28`}
                />
              </label>
            )}
    </>
  );
  const writeButtons = (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => write('fresh')} disabled={disabled || busy || briefOverLimit || !brief || filmTooLong || constrained || instructions.length > 4000} className={hasCode ? GHOST_BTN : PRIMARY_BTN}>
              {writing === 'fresh' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Code2 className="h-4 w-4" />}
              <span>{writing === 'fresh' ? 'Writing…' : hasCode ? 'Write from scratch' : 'Write the code'}</span>
            </button>
            {hasCode && (
              <button type="button" onClick={() => write('revise')} disabled={disabled || busy || briefOverLimit || codeOverLimit || !brief || filmTooLong || !canRevise || instructions.length > 4000} className={PRIMARY_BTN}>
                {writing === 'revise' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
                <span>{writing === 'revise' ? 'Revising…' : 'Revise code'}</span>
              </button>
            )}
          </div>
  );
  const sentInput = <ModelInputPreview preview={sentPreview} prompt={description.trim()} />;
  // The studio keeps the AI in one compact block above the code; the panel spreads it over the top.
  const aiBlock = studio ? (
    <div className="space-y-2">
      {briefField}
      {synthStudio && (
        <>
          <ComposerOptions options={direction} onChange={setDirection} names={laneNames ?? []} loop={loop} disabled={busy || disabled} />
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
      )}
      <div className="flex flex-wrap items-center gap-2">
        {writeButtons}
        <div className="min-w-0">{providerPicker}</div>
      </div>
      {separateInputs ? (
        <>
          <details><summary className="cursor-pointer text-xs">Revision input</summary>{sentInput}</details>
          {!constrained && <details><summary className="cursor-pointer text-xs">New song input</summary>
            <ModelInputPreview preview={freshPreview} prompt={description.trim()} />
          </details>}
        </>
      ) : sentInput}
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
      {sentInput}
    </>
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
      <div className="grid gap-3 @4xl:grid-cols-2 @4xl:items-start">
      <div className={`order-2 min-w-0 space-y-3 @4xl:order-none ${isScoreEngine ? '@4xl:row-span-4' : ''}`}>
      {studio && languagePicker}
      {synthStudio && (
        <div className="flex flex-wrap gap-2">
          {starter && <button type="button" className={PRIMARY_BTN} disabled={busy || disabled} onClick={() => loadLibrarySong(starter)}>Load {starter.title}</button>}
          <button type="button" className={GHOST_BTN} disabled={busy || disabled}
            onClick={() => loadLibrarySong(scoreStarter({ kind: 'ambient', seed: Math.floor(Math.random() * 2147483648) }))}>
            New ambient sketch
          </button>
        </div>
      )}
      {synthStudio && <FavoritePhrases source={code} loop={loop} onLoad={loadLibrarySong}
        score={scorePlayback?.engineScore} disabled={disabled || busy}
        canCapture={scorePlayback?.source === code && !scorePlayback.error} />}
      {studio && aiBlock}
      {synthStudio && scorePlayback?.engineScore && scorePlayback.source === code && !scorePlayback.error && (
        <>
          <SectionEditor key={code} original={scorePlayback.original ?? scorePlayback.engineScore} score={scorePlayback.engineScore}
            loop={loop} source={code} disabled={busy || disabled} onChange={applyStudio} />
          <StudioRoll score={scorePlayback.original ?? scorePlayback.engineScore} source={code} disabled={busy || disabled} onChange={applyStudio} />
        </>
      )}
      <div>
        <label htmlFor="music-code-editor" className={studio ? 'sr-only' : LABEL_CLASS}>{lang.label} code</label>
        <StudioEditor
          editorRef={editorRef}
          id="music-code-editor"
          value={shown}
          onChange={handleEditorChange}
          onKeyDown={handleEditorKeyDown}
          onBlur={() => { rememberCode(code); refreshScore(); }}
          disabled={disabled || busy}
          maxLength={MUSIC_CODE_MAX}
          placeholder={lang.placeholder}
          tall={studio}
          laneNames={laneNames}
          meter={isScoreEngine ? scorePlayback?.controls?.trackPeaks : null}
          playing={isScoreEngine && !!scorePlayback?.playing}
        />
      </div>

      {language === 'strudel' && parsedLayers && !parsedLayers.empty && (
        parsedLayers.ok ? (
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
                      disabled={disabled || busy}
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
        )
      )}

      {frameError && (
        <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-3 py-2 font-mono text-xs text-port-error">
          {frameError}
        </p>
      )}

      {isScoreEngine && (
        <ScoreStage
          key={`${language}-${songKey}`}
          engine={lang.stageEngine}
          refreshKey={scoreRefresh}
          revision={variation?.active ? variation : null}
          code={shown}
          disabled={disabled}
          onErrorLine={(message) => selectErrorLine(editorRef.current, message)}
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
          trackId={trackId}
          resolveTrackId={resolveTrackId ? ensureTrackId : null}
          description={description}
          title={title}
          disabled={disabled || briefOverLimit || codeOverLimit || !!writing || filmTooLong}
          onRendered={onRendered}
        />
        </div>
      ) : isScoreEngine ? (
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
            onLocate={(name) => {
              const section = findStudioSections(shown, laneNames).find((item) => item.name === name);
              const editor = editorRef.current;
              if (!section || !editor) { toast.error('No separate declaration for this lane'); return; }
              const lines = shown.split('\n');
              const start = lines.slice(0, section.startLine).reduce((sum, line) => sum + line.length + 1, 0);
              editor.focus();
              editor.setSelectionRange(start, start + lines[section.startLine].length);
              editor.closest('[data-studio-editor]')?.scrollTo?.(0, Math.max(0, section.startLine - 2) * 20);
            }}
            onEditWindows={editWindows}
            canEditWindows={canEditWindows}
          />
          <div className="order-5 min-w-0 space-y-2 @4xl:order-none">
          {studio && scorePlayback?.engineScore && (
            <StemAndAnalysis score={scorePlayback.engineScore} controls={scorePlayback.controls} disabled={busy || disabled || scorePlayback.source !== code} />
          )}
          <div className="flex flex-wrap items-end gap-2">
            {studio && <div className="w-28">{lengthField}</div>}
            {!studio && [lang.demo, ...(lang.moreDemos || [])].map((demo, index, demos) => (
              <button
                key={demo.title}
                type="button"
                onClick={() => loadDemoSong(language, undefined, demo)}
                disabled={disabled || busy || code === demo.song}
                className={code.trim() ? GHOST_BTN : index === 0 ? PRIMARY_BTN : GHOST_BTN}
              >
                <Music className="h-4 w-4" />
                <span>{demos.length > 1 ? `Demo: ${demo.title}` : 'Demo song'}</span>
              </button>
            ))}
            <button
              type="button"
              onClick={saveScoreTake}
              disabled={disabled || busy || briefOverLimit || codeOverLimit || filmTooLong || !canSaveTo || !scorePlayback?.score || scorePlayback?.source !== code || !!scorePlayback?.error}
              className={PRIMARY_BTN}
            >
              {savePhase ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              <span>{savePhase === 'recording' ? 'Recording…' : savePhase === 'uploading' ? 'Saving…' : 'Save as take'}</span>
            </button>
            {savePhase === 'recording' && (
              <span className="pb-2 text-xs font-mono tabular-nums text-gray-500">
                {formatTimecode(recordedSec)}{' / '}{formatTimecode(takeSec)}
              </span>
            )}
          </div>
          {!scorePlayback?.score && (
            <p className="text-xs text-gray-500">Play the song before saving a take.</p>
          )}
          {scorePlayback?.error && (
            <p role="status" className="text-xs text-gray-500">Fix the compile error before saving. The broken edit is not recorded.</p>
          )}
          {!studio && (
            <p className="text-xs text-gray-500">
              {`Saving renders ${takeLength}s of the accepted song; it takes a few seconds.`}
            </p>
          )}
          </div>
        </>
      ) : (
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
              controls={frameControlsRef.current}
              engineInfo={`${lang.label} ${lang.version}`}
            />
          </div>
          <div className="flex flex-wrap items-end gap-2">
            {studio && <div className="w-28">{lengthField}</div>}
            <button type="button" onClick={save} disabled={disabled || busy || briefOverLimit || codeOverLimit || !frameReady || !hasCode || !canSaveTo || filmTooLong} className={PRIMARY_BTN}>
              {savePhase ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              <span>{savePhase === 'recording' ? 'Recording…' : savePhase === 'uploading' ? 'Saving…' : 'Save as take'}</span>
            </button>
            {savePhase === 'recording' && (
              <span className="text-xs font-mono tabular-nums text-gray-500">
                {formatTimecode(recordedSec)}{' / '}{formatTimecode(takeSec)}
              </span>
            )}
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
      )}
      </div>
      </div>
    </div>
  );
}
