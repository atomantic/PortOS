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
 * `allowParts` offers the SuperCollider part mixer. A host that needs a single
 * stereo cue (Film, Code Animation) leaves it off.
 *
 * PortOS Synth, the score language, ships demo songs (the demo buttons, the
 * studio's library, or `initialLanguage` with `loadDemo`) so the engine can be
 * heard without an AI provider.
 *
 * `initialLanguage` follows its host: a change switches the panel, and
 * `onLanguageChange` reports the buttons back so the host can sync the active
 * language.
 *
 * The LLM call fires only from the Write/Revise buttons (no cold-bootstrap LLM
 * calls). The latest code is remembered per viewer in localStorage, tagged
 * with the language it was written in, so a reload doesn't lose it.
 */

import { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ImportSample } from './studio/StudioInputs';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../lib/safeStorage.js';
import { clamp } from '../../lib/formatters';
import { GHOST_BTN } from './designerStyles';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';

import useCodeFrame from './useCodeFrame';
import useScoreStudio from './useScoreStudio';

import { LANGUAGES, DEFAULT_LANGUAGE, TAKE_SEC, supportsCodeLanguage } from './codePanelLanguages';
import { CodeLanguagePicker, PanelEditor, selectErrorLine } from './CodePanelEditor';
import { CodePanelTransport, TakeLengthField } from './CodePanelTransport';
import { CodePanelWriter, useCodeWriter } from './CodePanelWriter';
import useCodeTake from './useCodeTake';
import useCodeSongLibrary from './useCodeSongLibrary';
import { showBoardUndoToast } from '../ui/BoardUndoToast';

export { supportsCodeLanguage };

const CODE_KEY = 'portos.musicDesigner.strudelCode';
// Typed code is saved this long after the last keystroke, and again on blur.
const DRAFT_SAVE_MS = 500;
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

function describeCodePanel({ code, description, scene, audioReference, language, lengthInput, fixedLengthSec }) {
  const codeOverLimit = isTextOverLimit(code, MUSIC_CODE_MAX);
  const brief = description.trim() || scene.trim() || audioReference;
  const maxTakeSec = language === 'supercollider' ? TAKE_SEC.SUPERCOLLIDER_MAX : TAKE_SEC.MAX;
  const filmTooLong = language !== 'synth' && !!fixedLengthSec && fixedLengthSec > maxTakeSec;
  const hasCode = !!code.trim();
  const lang = LANGUAGES[language];
  const serverRendered = !!lang.serverRendered;
  const isScoreEngine = language === 'synth';
  const takeLength = fixedLengthSec || clamp(Number(lengthInput) || TAKE_SEC.DEFAULT, isScoreEngine ? 1 : TAKE_SEC.MIN, isScoreEngine ? Infinity : maxTakeSec);
  return { codeOverLimit, brief, filmTooLong, hasCode, lang, serverRendered, isScoreEngine, takeLength, maxTakeSec };
}

export default function CodePanel({
  trackId, disabled = false, description = '', lyrics = '', title = '',
  providerId, model, effort, providerPicker, onRendered,
  scene = '', fixedLengthSec = null, draftKey = null, resolveTrackId = null,
  initialLanguage = null, defaultLanguage = null, loadDemo = false, onDemoLoaded = null, onLanguageChange = null,
  storageKey = CODE_KEY, layout = 'panel', starter = null, briefField = null, briefOverLimit = false, onSongLoaded = null,
  remixSong = null, onRemixLoaded = null, songLink = null, midiTrack = null, allowParts = false, codeActions = null, renderTrackPicker = null, newTrackRequest = null,
}) {
  // 'studio' is the full-width Code tab: the AI row sits above the code, the song
  // library replaces the demo buttons and the explanatory copy is dropped.
  const studio = layout === 'studio';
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
  const [writing, setWriting] = useState(null); // fresh or revise
  const languageRef = useRef(language);
  languageRef.current = language;
  const { codeOverLimit, brief, filmTooLong, hasCode, lang, serverRendered, isScoreEngine, takeLength, maxTakeSec } =
    describeCodePanel({ code, description, scene, audioReference, language, lengthInput, fixedLengthSec });
  const take = useCodeTake({ trackId, description, title, onRendered, resolveTrackId, mountedRef, takeLength,
    fixedLengthSec, lengthTypedRef, lang, saveBlocked: codeOverLimit || briefOverLimit || filmTooLong });
  const { savePhase, saveContextRef } = take;
  const frame = useCodeFrame({ code, language, languageRef, editorRef, selectErrorLine, replaceCode, take });
  const score = useScoreStudio({ code, language, synthStudio, disabled: disabled || !!writing || !!savePhase, guidance, replaceCode, take });
  const { scorePlayback, variation } = score;
  const busy = !!writing || !!savePhase || !!variation;
  const locked = disabled || busy;
  const rememberCode = (next, lang = language) => {
    const id = draftKey || saveContextRef.current.trackId;
    if (id) safeWriteJsonStorage(storageKey, { trackId: id, code: next, language: lang });
  };
  // A pending typed-draft save. Unmount flushes it so a keystroke just before leaving is kept.
  const draftSaveRef = useRef(null);
  const cancelDraftSave = () => {
    clearTimeout(draftSaveRef.current?.timer);
    draftSaveRef.current = null;
  };
  const flushDraftSave = () => {
    const pending = draftSaveRef.current;
    if (!pending) return;
    cancelDraftSave();
    pending.save();
  };
  useEffect(() => flushDraftSave, []);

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
    if (typing) {
      cancelDraftSave();
      draftSaveRef.current = { save: () => rememberCode(next, target), timer: setTimeout(flushDraftSave, DRAFT_SAVE_MS) };
    } else {
      cancelDraftSave();
      rememberCode(next, target);
    }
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
  // The replaced code comes back from the toast's Undo, language and all.
  const switchLanguage = (next) => {
    if (next === languageRef.current || busy) return;
    const previous = { code, language: languageRef.current };
    replaceCode('', { target: next });
    if (!previous.code.trim()) return;
    showBoardUndoToast(`Cleared the ${LANGUAGES[previous.language]?.label ?? 'previous'} code. Undo brings it back.`, async () => {
      replaceCode(previous.code, { target: previous.language, clearHistory: true });
      return true;
    });
  };

  // A host that keeps the language in the URL (`/music/daw/code/:language`) moves
  // the panel when the address changes (a ⌘K link, Back).
  useEffect(() => {
    if (LANGUAGES[currentLanguage(initialLanguage)]) switchLanguage(currentLanguage(initialLanguage));
  }, [initialLanguage]);

  const { loadedTitle, loadedSongRef, loadDemoSong, loadLibrarySong, startNewTrack } = useCodeSongLibrary({
    code, language, initialLanguage, replaceCode, busy, take, lengthTypedRef, setLengthInput,
    loadDemo, onDemoLoaded, initialStored, remixSong, onRemixLoaded, onSongLoaded,
  });

  const lastNewTrackRequest = useRef(null);
  useEffect(() => {
    if (!newTrackRequest || lastNewTrackRequest.current === newTrackRequest) return;
    lastNewTrackRequest.current = newTrackRequest;
    startNewTrack(currentLanguage(initialLanguage) || language);
  }, [newTrackRequest]);

  const writer = useCodeWriter({ mountedRef, briefOverLimit, codeOverLimit, brief, description, lyrics, scene,
    fixedLengthSec, audioReference, code, language, providerId, model, effort, synthStudio, hasCode, replaceCode, score, writing, setWriting, writeError, setWriteError });
  useScoreTakeLength(language, scorePlayback, lengthTypedRef, setLengthInput);
  // Host actions that need the code in the editor (Open in DAW) sit beside the song link.
  const hostActions = codeActions?.({ code, language, hasCode, locked });
  const languagePicker = <CodeLanguagePicker {...{ studio, language, locked, switchLanguage, loadLibrarySong,
    startNewTrack, loadedTitle, renderTrackPicker, songLink: hostActions ? <>{songLink}{hostActions}</> : songLink }} />;
  const lengthField = <TakeLengthField {...{ fixedLengthSec, serverRendered, isScoreEngine, maxTakeSec, lengthInput,
    lengthTypedRef, setLengthInput, locked }} />;
  const aiBlock = <CodePanelWriter {...{ writer, score, studio, synthStudio, briefField, hasCode, locked, serverRendered,
    referenceKey, audioReference, setReferenceSummary, guidance, setGuidance, disabled, busy, code, brief, filmTooLong,
    codeOverLimit, briefOverLimit, description, lyrics, scene, language, fixedLengthSec, providerPicker, lengthField }} />;
  return (
    <CodePanelLayout {...{ studio, lang, language, serverRendered, isScoreEngine, synthStudio, filmTooLong, maxTakeSec,
      fixedLengthSec, languagePicker, aiBlock, visual, collapsed, setCollapsed, scorePlayback }}
      editor={<PanelEditor {...{ studio, synthStudio, languagePicker, focus, onFocusLane, score, code, starter, locked,
        loadLibrarySong, aiBlock, visual, lang, editorRef, replaceCode, frame, rememberCode, isScoreEngine, language,
        disabled, setCollapsed }} />}
      transport={<CodePanelTransport {...{ studio, lengthField, trackId, resolveTrackId, code, description, title, disabled,
        onRendered, frame, language, lang, hasCode, score, visual, onFocusLane, editorRef, busy, loadDemoSong,
        take, locked, writing, takeLength, loadedSong: loadedSongRef.current, serverRendered, isScoreEngine,
        guidance, setGuidance, midiTrack, allowParts }} />}
    />
  );
}

// Until the length is edited, a Synth take follows the compiled song's duration.
function useScoreTakeLength(language, scorePlayback, lengthTypedRef, setLengthInput) {
  const songSeconds = language === 'synth' ? scorePlayback?.score?.seconds : null;
  useEffect(() => {
    if (lengthTypedRef.current || !(songSeconds > 0)) return;
    setLengthInput(String(Math.ceil(songSeconds)));
  }, [songSeconds]);
}

function CodePanelLayout({ studio, lang, language, serverRendered, isScoreEngine, synthStudio, filmTooLong, maxTakeSec,
  fixedLengthSec, languagePicker, aiBlock, visual, collapsed, setCollapsed, scorePlayback, editor, transport }) {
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
          The film is {fixedLengthSec}s; coded audio renders at most {maxTakeSec}s. Use a music model for this film, or shorten it.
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
            {editor}
          </div>

          {transport}
        </div>
      </div>
    </div>
  );
}
