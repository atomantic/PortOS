import ProgressBar from '../../../ui/ProgressBar.jsx';
import { shuffle } from '../../../../../../server/lib/arrayUtils.js';
import { useState, useEffect, useRef, useCallback } from 'react';
import { ChevronLeft, Check, SkipForward } from '../../../icons';
import { submitMemoryPractice } from '../../../../services/apiMeatspace.js';
import PostCompletionActions from '../PostCompletionActions';
import useCompletionSave from '../useCompletionSave';
import { selectElementFlashDeck } from './elementsData';

// =============================================================================
// ELEMENT FLASH MODE
// =============================================================================

export default function ElementFlashMode({ item, mastery, onBack, onComplete, onPracticeStart }) {
  const elementMap = item.content?.elementMap || {};

  // Own the queue for this mounted practice session so answers can schedule
  // retries without reshuffling the current question on each keystroke.
  const [questions, setQuestions] = useState(() => {
    // Mix weak unmastered elements with a 20% maintenance share of mastered elements, then interleave the deck.
    return shuffle(selectElementFlashDeck(elementMap, mastery, 15)).map(([symbol, info]) => {
      const askSymbol = Math.random() > 0.5;
      return askSymbol
        ? { prompt: info.name, expected: symbol, element: symbol, label: 'What symbol?' }
        : { prompt: `${symbol} (${info.atomicNumber})`, expected: info.name, element: symbol, label: 'What element?' };
    });
  });

  const [idx, setIdx] = useState(0);
  const [answer, setAnswer] = useState('');
  const [showResult, setShowResult] = useState(null);
  const [results, setResults] = useState([]);
  const [endedEarly, setEndedEarly] = useState(false);
  const [startTime] = useState(Date.now());
  const inputRef = useRef(null);
  const verdictRef = useRef(null);
  const startedRef = useRef(false);
  const isComplete = endedEarly || idx >= questions.length;

  const { ensureSaved, saveError } = useCompletionSave(results.length > 0 && isComplete, () => [
    () => submitMemoryPractice(item.id, {
      mode: 'element-flash', chunkId: null,
      results: results.map(r => ({ correct: r.correct, element: r.element, expected: r.expected, answered: r.answered, ...(r.retry ? { retry: true } : {}) })),
      totalMs: Date.now() - startTime,
    }),
  ]);

  function save(continueDaily) {
    return ensureSaved().then(([r]) => onComplete(r?.mastery, continueDaily));
  }

  useEffect(() => { inputRef.current?.focus(); }, [idx]);
  // The answer input unmounts on submit: hand focus to the verdict region (a non-button, so the still-down Enter cannot activate Next).
  useEffect(() => { if (showResult) verdictRef.current?.focus(); }, [showResult]);

  const next = useCallback(() => {
    setIdx(prev => prev + 1);
    setAnswer('');
    setShowResult(null);
  }, []);

  // While a result is showing the answer input is unmounted, so its Enter
  // handler is gone — bind a window listener so a second Enter/Return advances
  // to the next question (mirrors the "Next" button) instead of doing nothing.
  useEffect(() => {
    if (!showResult) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Enter' || e.repeat) return;
      // Don't hijack Enter that a focused control (the Back/Next buttons fire
      // their own activation) or an open overlay/dialog (e.g. the command
      // palette) already owns — otherwise a focused Next button double-advances
      // and an Enter meant for the overlay leaks through to the quiz. Only act
      // when no interactive element owns the keystroke (focus is on the body).
      if (e.target?.closest?.('button, a, input, textarea, select, [role="dialog"], [role="menu"], [contenteditable="true"]')) return;
      e.preventDefault();
      next();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showResult, next]);

  if (isComplete) {
    const correct = results.filter(r => r.correct).length;
    const pct = results.length ? Math.round((correct / results.length) * 100) : 0;
    const scoreColor = pct >= 80 ? 'text-port-success' : pct >= 50 ? 'text-port-warning' : 'text-port-error';

    return (
      <div className="space-y-6 max-w-2xl">
        <div className="flex items-center gap-3">
          <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
            <ChevronLeft size={20} />
          </button>
          <h2 className="text-xl font-bold text-white">Element Flash Complete</h2>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center">
          <div className={`text-5xl font-bold font-mono ${scoreColor} mb-2`}>{pct}%</div>
          <div className="text-gray-400 text-sm">{correct} of {results.length} correct</div>
        </div>
        {results.filter(r => !r.correct).length > 0 && (
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <h3 className="text-sm font-medium text-gray-400 mb-3">Missed</h3>
            <div className="grid grid-cols-2 gap-2">
              {results.filter(r => !r.correct).map((r, i) => (
                <div key={i} className="text-xs bg-port-bg rounded p-2">
                  <span className="text-port-error">{r.answered || '?'}</span>
                  <span className="text-gray-500 mx-1">&rarr;</span>
                  <span className="text-port-success">{r.expected}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {saveError && <p role="alert" className="text-sm text-port-error">{saveError}</p>}
        <PostCompletionActions onSave={() => save(false)} onContinue={() => save(true)} />
      </div>
    );
  }

  const q = questions[idx];

  function finishEarly() {
    if (results.length === 0) return;
    setShowResult(null);
    setEndedEarly(true);
  }

  function check(skipped = false) {
    if (showResult) return;
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    const isCorrect = !skipped && answer.trim().toLowerCase() === q.expected.toLowerCase();
    // Corrective feedback now, retrieval after three other questions. Each
    // target gets at most two retries; the whole practice stays under 45 turns.
    if (!isCorrect && (q.retry || 0) < 2) {
      setQuestions(previous => {
        const deck = [...previous];
        const alternatives = previous.filter(candidate => candidate.element !== q.element);
        if (!alternatives.length) return deck;
        const gap = 3;
        const missing = Math.max(0, gap - (deck.length - idx - 1));
        if (deck.length + missing + 1 > 45) return deck;
        for (let i = 0; i < missing; i++) {
          deck.push({ ...alternatives[i % alternatives.length], retry: 2 });
        }
        deck.splice(idx + gap + 1, 0, { ...q, retry: (q.retry || 0) + 1 });
        return deck;
      });
    }
    setResults(prev => [...prev, { correct: isCorrect, expected: q.expected, answered: answer.trim(), element: q.element, retry: q.retry > 0 }]);
    setShowResult(isCorrect ? 'correct' : 'wrong');
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
          <ChevronLeft size={20} />
        </button>
        <h2 className="text-lg font-bold text-white">Element Flash</h2>
        <div className="flex items-center gap-3 ml-auto">
          {results.length > 0 && (
            <button
              type="button"
              onClick={finishEarly}
              className="port-btn port-btn-secondary px-2.5 py-1 text-xs"
            >
              Finish &amp; save
            </button>
          )}
          <span className="text-gray-500 text-sm">{idx + 1} / {questions.length}</span>
        </div>
      </div>

      <p className="text-sm text-gray-400">Missed pairs return after other questions for another recall attempt. Up to 45 questions; unfinished learning carries into future practice.</p>
      <ProgressBar
        percent={((idx + 1) / questions.length) * 100}
        label="Element flash question progress"
        valueText={`Question ${idx + 1} of ${questions.length}`}
        tone="success"
        track="border"
      />

      <div className="bg-port-card border border-port-border rounded-lg p-8 text-center">
        <div className="text-3xl font-bold text-white mb-2">{q.prompt}</div>
        <div className="text-gray-500 text-sm">{q.label}</div>

        <div ref={verdictRef} role="status" aria-live="polite" tabIndex={-1} className="outline-hidden">
          {showResult && (
            <div className={`mt-6 text-lg font-medium ${showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
              {showResult === 'correct' ? 'Correct!' : `Answer: ${q.expected}. Study this pairing before continuing.`}
            </div>
          )}
        </div>
        {!showResult && (
          <input
            ref={inputRef}
            type="text"
            value={answer}
            onChange={e => setAnswer(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') check(); }}
            className="mt-6 w-48 bg-port-bg border border-port-border rounded-lg px-4 py-2.5 text-white text-center text-lg placeholder-gray-600 focus:border-port-accent focus:outline-hidden"
            placeholder="..."
            aria-label="Your answer"
            autoComplete="off"
          />
        )}
      </div>

      <div className="flex gap-3">
        {showResult ? (
          <button onClick={next} className="port-btn port-btn-primary flex-1 flex gap-2">
            Next
          </button>
        ) : (
          <>
            <button
              onClick={() => check()}
              disabled={!answer.trim()}
              className="port-btn port-btn-primary flex-1 flex gap-2"
            >
              <Check size={16} /> Check
            </button>
            <button
              aria-label="Skip"
              onClick={() => check(true)}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-4 py-2.5 bg-port-card border border-port-border rounded-lg text-gray-400 hover:text-white transition-colors"
            >
              <SkipForward size={16} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}
