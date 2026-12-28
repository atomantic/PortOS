import ProgressBar from '../../../ui/ProgressBar.jsx';
import { useState, useEffect, useRef } from 'react';
import { ChevronLeft, Check, SkipForward } from '../../../icons';
import { submitMemoryPractice } from '../../../../services/apiMeatspace.js';
import { shouldIgnoreGlobalKey } from '../../../../lib/a11yKeyboard';
import PostCompletionActions from '../PostCompletionActions';
import useCompletionSave from '../useCompletionSave';

// =============================================================================
// FILL BLANK MODE (lyrics-specific)
// =============================================================================

export default function FillBlankMode({ item, onBack, onComplete, onPracticeStart }) {
  const lines = (item.content?.lines || []).filter(l => l.elements?.length > 0);
  const [idx, setIdx] = useState(0);
  const [answer, setAnswer] = useState('');
  const [showResult, setShowResult] = useState(null);
  const [results, setResults] = useState([]);
  const [endedEarly, setEndedEarly] = useState(false);
  const [startTime] = useState(Date.now());
  const inputRef = useRef(null);
  const verdictRef = useRef(null);
  const startedRef = useRef(false);
  const isComplete = endedEarly || idx >= lines.length;

  const { ensureSaved, saveError } = useCompletionSave(results.length > 0 && isComplete, () => [
    () => submitMemoryPractice(item.id, {
      mode: 'fill-blank', chunkId: null,
      results: results.map(r => ({ correct: r.correct, expected: r.expected, answered: r.answered })),
      totalMs: Date.now() - startTime,
    }),
  ]);

  function save(continueDaily) {
    return ensureSaved().then(([r]) => onComplete(r?.mastery, continueDaily));
  }

  useEffect(() => { inputRef.current?.focus(); }, [idx]);
  // The answer input unmounts on submit: hand focus to the verdict region (a non-button, so the still-down Enter cannot activate Next).
  useEffect(() => { if (showResult) verdictRef.current?.focus(); }, [showResult]);

  // Enter advances from the verdict, matching the first mode and the Next button.
  useEffect(() => {
    if (!showResult) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Enter' || shouldIgnoreGlobalKey(e)) return;
      e.preventDefault();
      next();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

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
          <h2 className="text-xl font-bold text-white">Fill the Lyrics Complete</h2>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center">
          <div className={`text-5xl font-bold font-mono ${scoreColor} mb-2`}>{pct}%</div>
          <div className="text-gray-400 text-sm">{correct} of {results.length} lines correct</div>
        </div>
        {saveError && <p role="alert" className="text-sm text-port-error">{saveError}</p>}
        <PostCompletionActions onSave={() => save(false)} onContinue={() => save(true)} />
      </div>
    );
  }

  const line = lines[idx];
  const elementMap = item.content?.elementMap || {};

  // Blank out element names
  const words = line.text.split(/\s+/);
  const blankedWords = [];
  const display = words.map(w => {
    const clean = w.toLowerCase().replace(/[,.\s]/g, '');
    for (const [sym, info] of Object.entries(elementMap)) {
      if (info.name.toLowerCase() === clean && line.elements?.includes(sym)) {
        blankedWords.push(info.name);
        return '________';
      }
    }
    return w;
  }).join(' ');

  function finishEarly() {
    if (results.length === 0) return;
    setShowResult(null);
    setEndedEarly(true);
  }

  function check(skipped = false) {
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    const userWords = skipped ? [] : answer.split(',').map(w => w.trim().toLowerCase());
    const expectedWords = blankedWords.map(w => w.toLowerCase());
    const allCorrect = expectedWords.every((ew, i) => userWords[i] === ew);
    setResults(prev => [...prev, {
      correct: allCorrect,
      expected: blankedWords.join(', '),
      answered: skipped ? '' : answer,
    }]);
    setShowResult(allCorrect ? 'correct' : 'wrong');
  }

  function next() {
    setIdx(prev => prev + 1);
    setAnswer('');
    setShowResult(null);
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
          <ChevronLeft size={20} />
        </button>
        <h2 className="text-lg font-bold text-white">Fill the Lyrics</h2>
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
          <span className="text-gray-500 text-sm">{idx + 1} / {lines.length}</span>
        </div>
      </div>

      <ProgressBar
        percent={((idx + 1) / lines.length) * 100}
        label="Fill the lyrics progress"
        valueText={`Line ${idx + 1} of ${lines.length}`}
        tone="success"
        track="border"
      />

      <div className="bg-port-card border border-port-border rounded-lg p-6">
        <div className="text-white text-lg leading-relaxed mb-4 font-mono">{display}</div>
        <div className="text-gray-500 text-xs mb-2">
          Element symbols in this line: {line.elements?.join(', ')}
        </div>

        <div ref={verdictRef} role="status" aria-live="polite" tabIndex={-1} className="outline-none">
          {showResult && (
            <div className="space-y-2 mt-4">
              <div className={`text-sm ${showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
                {showResult === 'correct' ? 'Correct!' : `Expected: ${blankedWords.join(', ')}`}
              </div>
              <div className="text-sm text-gray-400">{line.text}</div>
            </div>
          )}
        </div>
        {!showResult && (
          <div className="mt-4">
            <div className="text-gray-400 text-xs mb-1">Name the blanked elements (comma-separated):</div>
            <input
              ref={inputRef}
              type="text"
              value={answer}
              onChange={e => setAnswer(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') check(); }}
              placeholder={`${blankedWords.length} element${blankedWords.length > 1 ? 's' : ''}...`}
              aria-label="Missing elements"
              className="w-full bg-port-bg border border-port-border rounded px-4 py-2.5 text-white placeholder-gray-600 focus:border-port-accent focus:outline-none"
            />
          </div>
        )}
      </div>

      <div className="flex gap-3">
        {showResult ? (
          <button onClick={next} className="port-btn port-btn-primary flex-1 flex gap-2">
            {idx + 1 < lines.length ? 'Next' : 'Finish'}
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
