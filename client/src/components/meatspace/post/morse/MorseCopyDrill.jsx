import { useState, useRef } from 'react';
import { Headphones, CheckCircle, XCircle, Play, Volume2 } from '../../../icons';
import {
  MIN_ADVANCE_EFFECTIVE_WPM,
  canAdvanceMorseLevel,
  getMorseMaterialAvailability,
  getMorseMaterialFallbackNotice,
  selectMorsePrompt,
} from '../../../../lib/morsePractice.js';
import PostCompletionActions from '../PostCompletionActions';
import { startRetryableSaves } from '../completionSave';
import { KOCH_ORDER, ROUND_SIZE, playMorse, toMorse, resultsToItems } from './morseData';

export default function MorseCopyDrill({ prefs, progress, updatePrefs, ensureCtx, claimSession, releaseSession, onExit, onContinue, onSessionComplete, onRoundSubmit, onPracticeStart, headCopy = false }) {
  const [prompt, setPrompt] = useState('');
  const [input, setInput] = useState('');
  const [results, setResults] = useState([]);
  // Only whether the latest answer is still on screen — the answer itself is
  // read back out of `results`, so there is one record per question, not two.
  const [verdictOpen, setVerdictOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState(null);
  const [done, setDone] = useState(false);
  const [unlockedLetter, setUnlockedLetter] = useState(null);
  const [unlockBlockedBySpeed, setUnlockBlockedBySpeed] = useState(false);
  const [selection, setSelection] = useState(null);
  const inputRef = useRef(null);
  const roundStartRef = useRef(0);
  // Set when a prompt finishes playing; drives per-question responseMs (time from
  // "audio done" to the user's submit) recorded per character in the round.
  const questionStartRef = useRef(0);
  const saveRef = useRef(() => Promise.resolve());
  const startedRef = useRef(false);
  // Re-entrancy guard. On the first play of a session `ensureCtx()` awaits the
  // iOS audio-unlock, and `prompt`/`playing` aren't set until after it — so the
  // Start Round / New Round button stays live during that window. A second tap
  // would otherwise start a second overlapping playPrompt, scheduling two Morse
  // prompts over each other with the UI tracking only whichever set state last.
  // A ref (not `playing` state) because it must gate synchronously, before the
  // first await, where a state update wouldn't have rendered yet.
  const playingRef = useRef(false);
  // Tracks the lowest character/effective WPM actually used to play prompts
  // (including replays) during the active round so mid-round or post-playback
  // slider bumps cannot retroactively qualify a slow round for advancement.
  const roundMinWpmRef = useRef(null);
  const roundMinEffectiveWpmRef = useRef(null);

  async function startRound() {
    if (playingRef.current) return;
    setResults([]);
    setVerdictOpen(false);
    setSelection(null);
    setDone(false);
    setUnlockedLetter(null);
    setUnlockBlockedBySpeed(false);
    roundMinWpmRef.current = null;
    roundMinEffectiveWpmRef.current = null;
    roundStartRef.current = Date.now();
    await playPrompt(true);
  }

  async function playPrompt(isNew) {
    if (playingRef.current) return;
    playingRef.current = true;
    setPlaybackError(null);
    // Claimed BEFORE the resume await so the context comes up on the iOS
    // `playback` session — this drill is pure synth with no media element, so
    // on the default `auto` session the ring/silent switch mutes the prompt
    // while the UI still says "playing...".
    claimSession();
    const ctx = await ensureCtx().catch((err) => {
      console.error(`❌ Morse prompt audio unavailable: ${err.message}`);
      return null;
    });
    // The per-mount context is close()d and nulled on unmount, so a play that
    // was still inside the iOS unlock window when the trainer went away has
    // nothing left to sound into. Bail rather than throwing into playMorse — and
    // hand the claim back, since no teardown will run for this play.
    if (!ctx) {
      releaseSession();
      setPlaying(false);
      playingRef.current = false;
      setPlaybackError('Audio playback could not start. Check your browser audio settings and try again.');
      return;
    }
    const nextSelection = isNew ? selectMorsePrompt({
      seed: `${roundStartRef.current}:${results.length}`,
      pool: KOCH_ORDER.slice(0, Math.max(2, Math.min(prefs.kochLevel, KOCH_ORDER.length))),
      progress,
      materialMode: prefs.materialMode,
      adaptive: prefs.adaptivePractice,
      groupLength: prefs.kochLevel >= 5 ? 5 : 1,
      recentChars: results.slice(-2).flatMap((result) => result.prompt.replace(/\s/g, '').split('')),
    }) : selection;
    const text = isNew ? nextSelection.text : prompt;
    if (isNew) {
      setPrompt(text);
      setSelection(nextSelection);
      setInput('');
      setVerdictOpen(false);
    }
    setPlaying(true);
    const playedWpm = prefs.wpm;
    const playedEffectiveWpm = Number.isFinite(prefs.effectiveWpm) ? Math.min(prefs.wpm, prefs.effectiveWpm) : prefs.wpm;
    roundMinWpmRef.current = roundMinWpmRef.current == null ? playedWpm : Math.min(roundMinWpmRef.current, playedWpm);
    roundMinEffectiveWpmRef.current = roundMinEffectiveWpmRef.current == null ? playedEffectiveWpm : Math.min(roundMinEffectiveWpmRef.current, playedEffectiveWpm);
    // Handle a synthesis failure locally: the handlers that call this function
    // intentionally fire-and-forget, so rethrowing would create an unhandled
    // rejection and strand the round's synchronous re-entrancy guard.
    const played = await playMorse(ctx, text, prefs).then(
      () => true,
      (err) => {
        console.error(`❌ Morse prompt playback failed: ${err.message}`);
        setPlaybackError('Audio playback could not finish. Try replaying the prompt.');
        return false;
      },
    ).finally(() => {
      releaseSession();
      setPlaying(false);
      playingRef.current = false;
    });
    if (!played) return;
    questionStartRef.current = Date.now();
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  function submit() {
    if (!prompt) return;
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    const guess = input.trim().toUpperCase();
    const correct = guess === prompt;
    const responseMs = questionStartRef.current ? Date.now() - questionStartRef.current : 0;
    const next = [...results, { prompt, guess, correct, responseMs, selection }];
    setResults(next);
    setVerdictOpen(true);
    if (next.length >= ROUND_SIZE) {
      finishRound(next);
    }
  }

  function nextQuestion() {
    setVerdictOpen(false);
    playPrompt(true);
  }

  function finishEarly() {
    if (results.length === 0) return;
    setVerdictOpen(false);
    finishRound(results, { early: true });
  }

  function finishRound(rs, { early = false } = {}) {
    const correctCount = rs.filter((r) => r.correct).length;
    const accuracy = Math.round((correctCount / rs.length) * 100);
    const patch = { bestAccuracy: Math.max(prefs.bestAccuracy, accuracy) };
    const items = resultsToItems(rs);
    const roundWpm = roundMinWpmRef.current ?? prefs.wpm;
    const roundEffectiveWpm = roundMinEffectiveWpmRef.current ?? (Number.isFinite(prefs.effectiveWpm) ? Math.min(prefs.wpm, prefs.effectiveWpm) : prefs.wpm);
    if (!early && canAdvanceMorseLevel({ items, accuracy, wpm: roundWpm, effectiveWpm: roundEffectiveWpm }) && prefs.kochLevel < KOCH_ORDER.length) {
      patch.kochLevel = prefs.kochLevel + 1;
    }
    const nextUnlockedLetter = patch.kochLevel ? KOCH_ORDER[patch.kochLevel - 1] : null;
    setUnlockedLetter(nextUnlockedLetter);
    setUnlockBlockedBySpeed(
      !early &&
      !nextUnlockedLetter &&
      accuracy >= 90 &&
      roundEffectiveWpm < MIN_ADVANCE_EFFECTIVE_WPM &&
      prefs.kochLevel < KOCH_ORDER.length,
    );
    updatePrefs(patch);
    setDone(true);
    const durationMs = roundStartRef.current ? Date.now() - roundStartRef.current : 0;
    const trainingPayload = {
      drillType: headCopy ? 'morse-head-copy' : 'morse-copy',
      questionCount: rs.length,
      correctCount,
      totalMs: durationMs,
    };
    // Persist the round server-side with per-character sent→guessed pairs (each
    // prompt/guess is aligned positionally so a 5-char group yields 5 items) —
    // the raw material for the confusion matrix and per-character mastery.
    const roundPayload = {
      mode: headCopy ? 'head-copy' : 'copy',
      kochLevel: prefs.kochLevel,
      wpm: roundWpm,
      farnsworthWpm: roundEffectiveWpm,
      durationMs,
      items,
      samplerVersion: rs[0]?.selection?.samplerVersion || selection?.samplerVersion,
      materialMode: rs[0]?.selection?.materialMode || selection?.materialMode,
      targetedChars: [...new Set(rs.flatMap((result) => result.selection?.targetedChars || selection?.targetedChars || []))],
    };
    saveRef.current = startRetryableSaves([
      onSessionComplete && (() => onSessionComplete(trainingPayload)),
      onRoundSubmit && (() => onRoundSubmit(roundPayload)),
    ]);
  }

  function onKey(e) {
    // A held Enter auto-repeats, which would answer and advance off one press.
    if (e.key !== 'Enter' || e.repeat) return;
    if (verdictOpen) nextQuestion();
    else if (input) submit();
  }

  if (done) {
    const correctCount = results.filter((r) => r.correct).length;
    const accuracy = Math.round((correctCount / results.length) * 100);
    const accColor = accuracy >= 90 ? 'text-port-success' : accuracy >= 70 ? 'text-port-warning' : 'text-port-error';
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-6 space-y-4">
        <div className="text-center">
          <div className={`text-5xl font-mono font-bold ${accColor}`}>{accuracy}%</div>
          <div className="text-gray-400 text-sm mt-1">{correctCount} / {results.length} correct</div>
          {unlockedLetter ? (
            <div className="text-port-success text-sm mt-3">
              ✓ Next letter unlocked: <span className="font-mono">{unlockedLetter}</span>
            </div>
          ) : unlockBlockedBySpeed && (
            <div className="text-port-text-muted text-sm mt-3">
              Unlocking the next letter requires at least {MIN_ADVANCE_EFFECTIVE_WPM} WPM effective speed.
            </div>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
          {results.map((r, i) => (
            <div
              key={i}
              className={`text-xs font-mono px-2 py-1.5 rounded border ${r.correct ? 'border-port-success/40 text-port-success' : 'border-port-error/40 text-port-error'}`}
            >
              {r.prompt} → {r.guess || '—'}
            </div>
          ))}
        </div>
        <PostCompletionActions
          saveLabel="Finish for Now"
          onSave={() => saveRef.current().then(onExit)}
          onContinue={() => saveRef.current().then(onContinue)}
        />
        <div className="flex justify-center">
          <button onClick={startRound} className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors">
            Practice Again
          </button>
        </div>
      </div>
    );
  }

  const materialAvailability = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: prefs.kochLevel });
  const nextPromptFallbackNotice = getMorseMaterialFallbackNotice({
    materialMode: prefs.materialMode,
    availability: materialAvailability,
  });
  const activeFallbackNotice = selection?.fallbackUsed
    ? (getMorseMaterialFallbackNotice({
        materialMode: selection.requestedMaterialMode,
        availability: materialAvailability,
      }) || selection.fallbackReason)
    : null;
  const effectiveSpeed = Number.isFinite(prefs.effectiveWpm) ? Math.min(prefs.wpm, prefs.effectiveWpm) : prefs.wpm;
  const belowAdvanceSpeed = effectiveSpeed < MIN_ADVANCE_EFFECTIVE_WPM && prefs.kochLevel < KOCH_ORDER.length;

  function raiseToAdvanceSpeed() {
    const patch = { effectiveWpm: MIN_ADVANCE_EFFECTIVE_WPM };
    if (prefs.wpm < MIN_ADVANCE_EFFECTIVE_WPM) {
      patch.wpm = MIN_ADVANCE_EFFECTIVE_WPM;
    }
    updatePrefs(patch);
  }

  if (!prompt) {
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-6 space-y-4 text-center">
        <Headphones size={32} className="text-cyan-400 mx-auto" />
        <p className="text-gray-300">
          Koch level <span className="font-mono text-white">{prefs.kochLevel}</span> — pool: {' '}
          <span className="font-mono text-port-accent">{KOCH_ORDER.slice(0, prefs.kochLevel).join(' ')}</span>
        </p>
        <p className="text-xs text-port-text-muted">
          {headCopy
            ? `Listen to a ${ROUND_SIZE}-question round. No code hints on the results screen — pure recall. Hit 90% at ${MIN_ADVANCE_EFFECTIVE_WPM}+ WPM effective speed to unlock the next letter.`
            : `Listen to a ${ROUND_SIZE}-question round. Hit 90% at ${MIN_ADVANCE_EFFECTIVE_WPM}+ WPM effective speed to unlock the next letter.`}
        </p>
        <p className="text-xs text-port-text-muted">{prefs.adaptivePractice ? 'Adaptive practice prioritizes repeated confusions while retaining full Koch-pool coverage.' : 'Balanced Koch-pool coverage is enabled.'}</p>
        {nextPromptFallbackNotice && (
          <p className="text-xs text-port-warning" role="status">
            {nextPromptFallbackNotice}
          </p>
        )}
        {belowAdvanceSpeed && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-port-warning/10 border border-port-warning/30 text-left text-xs text-port-warning" role="status">
            <span>
              Current effective speed ({effectiveSpeed} WPM) is below {MIN_ADVANCE_EFFECTIVE_WPM} WPM. You can still practice, but this round will not unlock the next letter.
            </span>
            <button
              type="button"
              onClick={raiseToAdvanceSpeed}
              className="port-btn port-btn-secondary shrink-0 px-3 py-1.5 text-xs"
            >
              Set speed to {MIN_ADVANCE_EFFECTIVE_WPM} WPM
            </button>
          </div>
        )}
        {playbackError && <p role="alert" className="text-sm text-port-error">{playbackError}</p>}
        <button
          onClick={startRound}
          className="port-btn port-btn-primary gap-2 px-6 py-3"
        >
          <Play size={16} /> Start Round
        </button>
      </div>
    );
  }

  // The question just answered: shown as the verdict while it is open, then as
  // a persistent recap under the next prompt.
  const latest = results[results.length - 1];
  const currentQuestion = verdictOpen ? results.length : results.length + 1;

  return (
    <div className="bg-port-card border border-port-border rounded-lg p-6 space-y-4">
      {playbackError && <p role="alert" className="text-sm text-port-error">{playbackError}</p>}
      {activeFallbackNotice && (
        <p className="text-xs text-port-warning text-center" role="status">
          {activeFallbackNotice}
        </p>
      )}
      <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
        <span>Question {currentQuestion} / {ROUND_SIZE}</span>
        <div className="flex items-center gap-3">
          {results.length > 0 && (
            <button
              type="button"
              onClick={finishEarly}
              className="port-btn port-btn-secondary px-2.5 py-1 text-xs"
            >
              Finish &amp; save
            </button>
          )}
          <button
            onClick={() => playPrompt(false)}
            disabled={playing}
            className="flex items-center gap-1 text-gray-400 hover:text-port-accent disabled:opacity-50 transition-colors"
          >
            <Volume2 size={14} /> Replay
          </button>
        </div>
      </div>
      {verdictOpen && selection && <p className="text-xs text-gray-500 text-center">{selection.reason}</p>}
      <div className="text-center py-6">
        {playing ? (
          <div className="text-cyan-400 text-sm animate-pulse">▮ ▮ ▮ playing...</div>
        ) : verdictOpen ? (
          <div className="space-y-3" data-testid="morse-verdict">
            {latest.correct ? (
              <CheckCircle size={36} className="text-port-success mx-auto" />
            ) : (
              <XCircle size={36} className="text-port-error mx-auto" />
            )}
            <div className="text-3xl font-mono font-bold text-port-accent tracking-widest">
              {latest.prompt}
            </div>
            {!headCopy && (
              <div className="font-mono text-port-accent/70 text-base tracking-widest">
                {toMorse(latest.prompt)}
              </div>
            )}
            {!latest.correct && (
              <div className="text-gray-400 text-xs pt-1">
                You typed <span className="font-mono text-white">{latest.guess || '—'}</span>
                {/* The guess's own pattern is what makes the miss teachable —
                    seeing -.- against -- is how K/M stops being a coin flip. */}
                {!headCopy && latest.guess && (
                  <span className="font-mono text-gray-500"> ({toMorse(latest.guess)})</span>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="text-gray-500 text-sm">Type what you heard, then Enter</div>
        )}
      </div>
      {/* Keeps the last answer readable through the next prompt, so a verdict
          dismissed in a hurry is still learnable. */}
      {!verdictOpen && latest && (
        <div
          role="status"
          className={`text-xs text-center font-mono ${latest.correct ? 'text-port-success' : 'text-port-error'}`}
          data-testid="morse-previous-answer"
        >
          Previous: <span className="tracking-widest">{latest.prompt}</span>
          {!headCopy && <span className="text-gray-500"> {toMorse(latest.prompt)}</span>}
          {latest.correct ? ' ✓' : <> → you typed <span className="tracking-widest">{latest.guess || '—'}</span> ✗</>}
        </div>
      )}
      {/* Stays mounted and focused through the verdict instead of handing focus
          to an autofocused Next button: the Enter that submitted is still down,
          and a focused button is activated natively by its own keypress/keyup or
          first auto-repeat — dismissing the verdict in the tick it appeared.
          readOnly, not disabled: disabled drops focus back to the button. */}
      <input
        ref={inputRef}
        value={input}
        onChange={(e) => setInput(e.target.value.toUpperCase().replace(/\s+/g, ' '))}
        onKeyDown={onKey}
        readOnly={verdictOpen}
        autoFocus
        className={`w-full px-4 py-3 bg-port-bg border rounded-lg text-white text-center font-mono text-lg uppercase tracking-widest outline-hidden ${verdictOpen ? 'border-port-border/50 opacity-60' : 'border-port-border focus:border-port-accent'}`}
        placeholder="????"
        aria-label="Decoded characters"
      />
      {verdictOpen && (
        <button
          onClick={nextQuestion}
          className="port-btn port-btn-primary w-full px-6 py-3"
        >
          {results.length >= ROUND_SIZE ? 'See Results' : 'Next'}
        </button>
      )}
    </div>
  );
}
