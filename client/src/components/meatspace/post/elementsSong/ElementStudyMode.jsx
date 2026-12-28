import ProgressBar from '../../../ui/ProgressBar.jsx';
import { useState, useMemo, useRef } from 'react';
import { ChevronLeft, Check, RotateCw } from '../../../icons';
import { submitMemoryPractice } from '../../../../services/apiMeatspace.js';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';
import PostCompletionActions from '../PostCompletionActions';
import useCompletionSave from '../useCompletionSave';
import { weakestFirstElements } from './elementsData';

// =============================================================================
// ELEMENT STUDY MODE (flash cards — flip to reveal, self-rate)
// =============================================================================

export default function ElementStudyMode({ item, mastery, onBack, onComplete, onPracticeStart }) {
  const elementMap = item.content?.elementMap || {};

  // Build the study deck once per item/mastery. Without memoization the
  // Math.random() front-side pick below re-runs on every render (e.g. each flip),
  // flipping which face shows mid-card — same footgun ElementFlashMode guards.
  const cards = useMemo(() => {
    return weakestFirstElements(elementMap, mastery).slice(0, 20).map(([symbol, info]) => ({
      symbol,
      info,
      // Fixed per-card front face so a flip doesn't swap which side is hidden.
      showSymbolFront: Math.random() > 0.5,
    }));
  }, [elementMap, mastery]);

  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [results, setResults] = useState([]);
  const [startTime] = useState(Date.now());
  const startedRef = useRef(false);
  const swapRef = useSwapFocus(`${idx} ${flipped}`);

  const { ensureSaved, saveError } = useCompletionSave(cards.length > 0 && idx >= cards.length, () => [
    () => submitMemoryPractice(item.id, {
      mode: 'element-study', chunkId: null,
      // Flash-card exposure is not scored retrieval. Keep the local self-rating
      // for this screen, but never submit it as mastery evidence.
      results: [],
      totalMs: Date.now() - startTime,
    }),
  ]);

  function save(continueDaily) {
    return ensureSaved().then(([r]) => onComplete(r?.mastery, continueDaily));
  }

  if (!cards.length) {
    return (
      <div className="space-y-6 max-w-2xl">
        <div className="flex items-center gap-3">
          <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
            <ChevronLeft size={20} />
          </button>
          <h2 className="text-lg font-bold text-white">Flash Cards</h2>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500 text-sm">
          No elements available to study yet.
        </div>
      </div>
    );
  }

  if (idx >= cards.length) {
    const known = results.filter(r => r.correct).length;
    const pct = Math.round((known / results.length) * 100);
    const scoreColor = pct >= 80 ? 'text-port-success' : pct >= 50 ? 'text-port-warning' : 'text-port-error';

    return (
      <div ref={swapRef} role="group" aria-label={`Flash cards complete. ${known} of ${results.length} marked known`} className="space-y-6 max-w-2xl">
        <div className="flex items-center gap-3">
          <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
            <ChevronLeft size={20} />
          </button>
          <h2 className="text-xl font-bold text-white">Flash Cards Complete</h2>
        </div>
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center">
          <div className={`text-5xl font-bold font-mono ${scoreColor} mb-2`}>{pct}%</div>
          <div className="text-gray-400 text-sm">{known} of {results.length} marked known</div>
        </div>
        {results.filter(r => !r.correct).length > 0 && (
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <h3 className="text-sm font-medium text-gray-400 mb-3">Keep studying</h3>
            <div className="grid grid-cols-2 gap-2">
              {results.filter(r => !r.correct).map((r, i) => (
                <div key={i} className="text-xs bg-port-bg rounded p-2">
                  <span className="text-port-warning font-mono">{r.element}</span>
                  <span className="text-gray-500 mx-1">&rarr;</span>
                  <span className="text-gray-300">{r.name}</span>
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

  const card = cards[idx];
  const info = card.info;
  const frontLabel = card.showSymbolFront ? 'What element?' : 'What symbol?';

  function rate(known) {
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    setResults(prev => [...prev, { correct: known, element: card.symbol, name: info.name }]);
    setIdx(prev => prev + 1);
    setFlipped(false);
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
          <ChevronLeft size={20} />
        </button>
        <h2 className="text-lg font-bold text-white">Flash Cards</h2>
        <span className="text-gray-500 text-sm ml-auto">{idx + 1} / {cards.length}</span>
      </div>

      <ProgressBar
        percent={((idx + 1) / cards.length) * 100}
        label="Flash card progress"
        valueText={`Card ${idx + 1} of ${cards.length}`}
        tone="success"
        track="border"
      />

      {/* The card: tap the front to flip; the back shows the full pairing. */}
      {flipped ? (
        <div ref={swapRef} role="group" aria-label={`Answer: ${card.symbol}, ${info.name}`} className="bg-port-card border border-emerald-500/40 rounded-lg p-8 text-center">
          <div className="text-[11px] text-gray-600 mb-1">{info.atomicNumber}</div>
          <div className="text-5xl font-bold font-mono text-white mb-2">{card.symbol}</div>
          <div className="text-xl text-emerald-400">{info.name}</div>
        </div>
      ) : (
        <button
          ref={swapRef}
          type="button"
          onClick={() => setFlipped(true)}
          className="w-full bg-port-card border border-port-border rounded-lg p-8 text-center hover:border-port-accent/50 transition-colors"
        >
          {card.showSymbolFront ? (
            <>
              <div className="text-[11px] text-gray-600 mb-1">{info.atomicNumber}</div>
              <div className="text-5xl font-bold font-mono text-white">{card.symbol}</div>
            </>
          ) : (
            <div className="text-4xl font-bold text-white">{info.name}</div>
          )}
          <div className="mt-4 flex items-center justify-center gap-1.5 text-gray-500 text-sm">
            <RotateCw size={14} /> Tap to reveal — {frontLabel}
          </div>
        </button>
      )}

      {flipped ? (
        <div className="flex gap-3">
          <button
            onClick={() => rate(false)}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-port-card border border-port-border rounded-lg text-gray-300 hover:border-port-warning/50 hover:text-port-warning transition-colors"
          >
            <RotateCw size={16} /> Study Again
          </button>
          <button
            onClick={() => rate(true)}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-port-success hover:bg-port-success/80 text-white rounded-lg transition-colors"
          >
            <Check size={16} /> Got It
          </button>
        </div>
      ) : (
        <button
          onClick={() => setFlipped(true)}
          className="port-btn port-btn-primary w-full flex gap-2"
        >
          Reveal
        </button>
      )}
    </div>
  );
}
