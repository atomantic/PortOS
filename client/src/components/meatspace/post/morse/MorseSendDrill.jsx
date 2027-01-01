import { useState, useEffect, useId, useRef, useCallback } from 'react';
import { CheckCircle, XCircle } from '../../../icons';
import {
  getMorseMaterialAvailability,
  getMorseMaterialFallbackNotice,
  selectMorsePrompt,
} from '../../../../lib/morsePractice.js';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';
import PostCompletionActions from '../PostCompletionActions';
import { startRetryableSaves } from '../completionSave';
import { KOCH_ORDER } from './morseData';

export default function MorseSendDrill({ keying, prefs, progress, onExit, onContinue, onSessionComplete, onRoundSubmit, onPracticeStart }) {
  const pickPrompt = useCallback((seed = Date.now()) => selectMorsePrompt({
    seed,
    pool: KOCH_ORDER.slice(0, Math.max(2, Math.min(prefs.kochLevel, KOCH_ORDER.length))),
    progress,
    materialMode: prefs.materialMode,
    adaptive: prefs.adaptivePractice,
    groupLength: prefs.kochLevel >= 5 ? 5 : 1,
  }), [prefs, progress]);
  const [selection, setSelection] = useState(() => pickPrompt());
  const [prompt, setPrompt] = useState(() => selection.text);
  const [feedback, setFeedback] = useState(null);
  const swapRef = useSwapFocus(Boolean(feedback));
  const resultId = useId();
  const promptStartRef = useRef(Date.now());
  const saveRef = useRef(() => Promise.resolve());
  const startedRef = useRef(false);

  // Drop any stale keying state from a prior session so "Your sending" starts empty.
  const { clear: clearKeying } = keying;
  useEffect(() => {
    clearKeying();
  }, [clearKeying]);

  function decodeNow() {
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    const target = prompt.toUpperCase();
    const got = keying.decoded.replace(/\s+/g, ' ').trim().toUpperCase();
    const correct = got === target;
    setFeedback({ correct, decoded: got, target });
    const durationMs = Date.now() - promptStartRef.current;
    const trainingPayload = {
      drillType: 'morse-send',
      questionCount: 1,
      correctCount: correct ? 1 : 0,
      totalMs: durationMs,
    };
    // Record per-character keying accuracy + timing. sent = target char, guessed =
    // what the decoder resolved at that position. responseMs is the inter-letter
    // keying interval (letterLog is on the same performance.now() clock, so only
    // deltas between consecutive letters are meaningful — first char has none).
    const targetChars = target.replace(/\s+/g, '').split('');
    const decodedChars = got.replace(/\s+/g, '').split('');
    const log = keying.getLetterLog?.() || [];
    // Align over the LONGER sequence (like copy mode) so an over-long send —
    // e.g. target `KM` keyed as `KMM` — records the surplus keyed character as an
    // empty-sent insertion error instead of silently scoring a perfect send.
    const len = Math.max(targetChars.length, decodedChars.length);
    const items = [];
    for (let i = 0; i < len; i++) {
      const sent = targetChars[i] ?? '';
      const guessed = decodedChars[i] ?? '';
      const at = log[i]?.at;
      const prevAt = log[i - 1]?.at;
      const responseMs = at != null && prevAt != null ? Math.max(0, Math.round(at - prevAt)) : 0;
      items.push({ sent, guessed, correct: sent === guessed, responseMs });
    }
    // Spacing is stripped for letter-level alignment (word gaps aren't Morse
    // characters), so a send that keys every letter right but botches the word
    // gap (e.g. `DE K1AB` sent as `DEK1AB`) would otherwise store as 100%. When
    // the exact-match failed on spacing alone, append one non-letter error item
    // (empty sent → excluded from the confusion matrix) so the round's accuracy
    // matches the exact-match verdict.
    if (!correct && items.length > 0 && items.every((it) => it.correct)) {
      items.push({ sent: '', guessed: ' ', correct: false, responseMs: 0 });
    }
    if (items.length > 0) {
      const roundPayload = { mode: 'send', durationMs, items, samplerVersion: selection.samplerVersion, materialMode: selection.materialMode, targetedChars: selection.targetedChars };
      saveRef.current = startRetryableSaves([
        onSessionComplete && (() => onSessionComplete(trainingPayload)),
        onRoundSubmit && (() => onRoundSubmit(roundPayload)),
      ]);
    } else {
      saveRef.current = startRetryableSaves([
        onSessionComplete && (() => onSessionComplete(trainingPayload)),
      ]);
    }
  }

  function nextPrompt() {
    keying.clear();
    setFeedback(null);
    const nextSelection = pickPrompt();
    setSelection(nextSelection);
    setPrompt(nextSelection.text);
    promptStartRef.current = Date.now();
  }

  const materialAvailability = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: prefs.kochLevel });
  const materialFallbackNotice = selection?.fallbackUsed
    ? (getMorseMaterialFallbackNotice({
        materialMode: selection.requestedMaterialMode,
        availability: materialAvailability,
      }) || selection.fallbackReason)
    : null;

  return (
    <div className="bg-port-card border border-port-border rounded-lg p-6 space-y-5">
      <div className="text-center">
        <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Send this</div>
        <div className="text-3xl font-mono font-bold text-white tracking-widest">{prompt}</div>
      </div>

      <p className="text-xs text-gray-500 text-center">
        Hold space (or tap the practice key on the right) to send dits and dahs. Use the reference tabs if you need a hint.
      </p>
      {materialFallbackNotice && (
        <p className="text-xs text-port-warning text-center" role="status">
          {materialFallbackNotice}
        </p>
      )}
      <p className="text-xs text-gray-500 text-center">{selection.reason}</p>

      <div className="bg-port-bg border border-port-border rounded-lg p-3 min-h-[3rem] flex flex-col items-center justify-center">
        <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">Your sending</div>
        {keying.decoded ? (
          <div className="font-mono text-white text-lg tracking-widest break-all">{keying.decoded}</div>
        ) : (
          <div className="text-[11px] text-gray-600 italic">waiting for your first key…</div>
        )}
      </div>

      {feedback ? (
        <div ref={swapRef} role="group" aria-labelledby={resultId} className="space-y-3">
          <div id={resultId} role="status" className="text-center">
            {feedback.correct ? (
              <CheckCircle size={36} className="text-port-success mx-auto" />
            ) : (
              <XCircle size={36} className="text-port-error mx-auto" />
            )}
            <div className={`text-sm font-medium mt-2 ${feedback.correct ? 'text-port-success' : 'text-port-error'}`}>{feedback.correct ? 'Correct' : 'Not quite'}</div>
            <div className="text-xs text-gray-400 mt-1">
              Decoded <span className="font-mono text-white">{feedback.decoded || '—'}</span>{' '}
              vs target <span className="font-mono text-port-accent">{feedback.target}</span>
            </div>
          </div>
          <PostCompletionActions
            saveLabel="Finish for Now"
            onSave={() => saveRef.current().then(onExit)}
            onContinue={() => saveRef.current().then(onContinue)}
          />
          <button onClick={nextPrompt} className="w-full px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors">
            Practice Another Prompt
          </button>
        </div>
      ) : (
        <div className="flex gap-3">
          <button ref={swapRef} onClick={decodeNow} className="port-btn port-btn-primary flex-1">
            Check
          </button>
          <button onClick={keying.clear} className="px-4 py-2.5 bg-port-card border border-port-border hover:border-port-accent text-gray-300 rounded-lg transition-colors">
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
