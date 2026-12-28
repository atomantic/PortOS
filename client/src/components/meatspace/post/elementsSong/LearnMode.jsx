import ProgressBar from '../../../ui/ProgressBar.jsx';
import { useState, useRef } from 'react';
import { ChevronLeft, Check } from '../../../icons';
import { submitMemoryPractice } from '../../../../services/apiMeatspace.js';
import PostCompletionActions from '../PostCompletionActions';
import useCompletionSave from '../useCompletionSave';

// =============================================================================
// LEARN MODE
// =============================================================================

export default function LearnMode({ item, onBack, onComplete, onPracticeStart }) {
  const [currentChunk, setCurrentChunk] = useState(0);
  const [revealedLines, setRevealedLines] = useState(1);
  const [complete, setComplete] = useState(false);
  const startedRef = useRef(false);

  function notifyPracticeStart() {
    if (startedRef.current) return;
    startedRef.current = true;
    onPracticeStart?.();
  }
  const chunks = item.content?.chunks || [];
  const chunk = chunks[currentChunk];
  const lines = chunk ? item.content.lines.slice(chunk.lineRange[0], chunk.lineRange[1] + 1) : [];

  const { ensureSaved, saveError } = useCompletionSave(complete, () => [
    () => submitMemoryPractice(item.id, {
      mode: 'learn', chunkId: null,
      results: [],
      totalMs: 0,
    }),
  ]);

  function save(continueDaily) {
    return ensureSaved().then(([r]) => onComplete(r?.mastery, continueDaily));
  }

  if (complete) {
    return (
      <div className="space-y-6 max-w-2xl">
        <h2 className="text-xl font-bold text-white">Lesson Complete</h2>
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-300">
          You finished every verse in The Elements Song.
        </div>
        {saveError && <p role="alert" className="text-sm text-port-error">{saveError}</p>}
        <PostCompletionActions onSave={() => save(false)} onContinue={() => save(true)} />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors">
          <ChevronLeft size={20} />
        </button>
        <h2 className="text-lg font-bold text-white">Learn — {chunk?.label || 'Elements Song'}</h2>
        <span className="text-gray-500 text-sm ml-auto">{currentChunk + 1} / {chunks.length}</span>
      </div>

      <ProgressBar
        percent={((currentChunk * 10 + revealedLines) / (chunks.length * 10)) * 100}
        label="Elements song learning progress"
        valueText={`Chunk ${currentChunk + 1} of ${chunks.length}`}
        tone="success"
        track="border"
      />

      <div className="bg-port-card border border-port-border rounded-lg p-6">
        <div role="status" aria-live="polite" className="sr-only">
          {lines[revealedLines - 1]?.text}
        </div>
        <div className="space-y-2">
          {lines.map((line, i) => (
            <div
              key={i}
              aria-hidden={i >= revealedLines}
              className={`text-sm leading-relaxed transition-all duration-300 ${
                i < revealedLines ? (i === revealedLines - 1 ? 'text-white font-medium text-base' : 'text-gray-400') : 'text-transparent select-none'
              }`}
            >
              {line.text}
              {i < revealedLines && line.elements?.length > 0 && (
                <span className="text-emerald-500/60 text-xs ml-2">
                  [{line.elements.join(', ')}]
                </span>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="flex gap-3">
        {revealedLines < lines.length ? (
          <button
            onClick={() => { notifyPracticeStart(); setRevealedLines(prev => prev + 1); }}
            className="port-btn port-btn-primary flex-1 flex gap-2"
          >
            Reveal Next Line
          </button>
        ) : currentChunk < chunks.length - 1 ? (
          <button
            onClick={() => { notifyPracticeStart(); setCurrentChunk(prev => prev + 1); setRevealedLines(1); }}
            className="port-btn port-btn-primary flex-1 flex gap-2"
          >
            Next Verse
          </button>
        ) : (
          <button
            onClick={() => { notifyPracticeStart(); setComplete(true); }}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-port-success hover:bg-port-success/80 text-white rounded-lg transition-colors"
          >
            <Check size={16} /> Complete
          </button>
        )}
      </div>
    </div>
  );
}
