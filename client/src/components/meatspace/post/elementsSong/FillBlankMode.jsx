import useTypedQuizSession from './useTypedQuizSession';
import TypedQuizShell from './TypedQuizShell';

// =============================================================================
// FILL BLANK MODE (lyrics-specific)
// =============================================================================

function findChunkForLineIndex(chunks, lineIndex) {
  for (const chunk of chunks || []) {
    const [start, end] = chunk.lineRange || [];
    if (lineIndex >= start && lineIndex <= end) return chunk.id;
  }
  return null;
}

const mapFillBlankResult = r => ({
  correct: r.correct,
  expected: r.expected,
  answered: r.answered,
  ...(r.chunkId ? { chunkId: r.chunkId } : {}),
  ...(r.elements?.length ? { elements: r.elements } : {}),
});

function blankLineElements(line, elementMap) {
  const blankedWords = [];
  const blankedElements = [];
  const display = line.text.split(/\s+/).map(w => {
    const clean = w.toLowerCase().replace(/[,.\s]/g, '');
    for (const [sym, info] of Object.entries(elementMap)) {
      if (info.name.toLowerCase() === clean && line.elements?.includes(sym)) {
        blankedWords.push(info.name);
        blankedElements.push(sym);
        return '________';
      }
    }
    return w;
  }).join(' ');
  const resultElements = blankedElements.length > 0
    ? [...new Set(blankedElements)]
    : [...new Set(line.elements || [])];
  return { display, blankedWords, resultElements };
}

export default function FillBlankMode({ item, onBack, onComplete, onPracticeStart }) {
  const chunks = item.content?.chunks || [];
  const lines = (item.content?.lines || [])
    .map((line, lineIndex) => ({ ...line, lineIndex, chunkId: findChunkForLineIndex(chunks, lineIndex) }))
    .filter(l => l.elements?.length > 0);
  const elementMap = item.content?.elementMap || {};

  const session = useTypedQuizSession({
    itemId: item.id, mode: 'fill-blank', totalCount: lines.length, mapResult: mapFillBlankResult, onComplete, onPracticeStart,
  });

  const line = session.isDone ? null : lines[session.idx];
  const { display, blankedWords, resultElements } = line
    ? blankLineElements(line, elementMap)
    : { display: '', blankedWords: [], resultElements: [] };

  function check(skipped = false) {
    session.submit((rawAnswer) => {
      const userWords = skipped ? [] : rawAnswer.split(',').map(w => w.trim().toLowerCase());
      const expectedWords = blankedWords.map(w => w.toLowerCase());
      return {
        correct: expectedWords.every((ew, i) => userWords[i] === ew),
        expected: blankedWords.join(', '),
        answered: skipped ? '' : rawAnswer,
        chunkId: line.chunkId,
        elements: resultElements,
      };
    });
  }

  return (
    <TypedQuizShell
      session={session}
      totalCount={lines.length}
      title="Fill the Lyrics"
      completeTitle="Fill the Lyrics Complete"
      resultUnit="lines"
      progressLabel="Fill the lyrics progress"
      progressValueText={`Line ${session.idx + 1} of ${lines.length}`}
      prompt={line && (
        <>
          <div className="text-white text-lg leading-relaxed mb-4 font-mono">{display}</div>
          <div className="text-gray-500 text-xs mb-2">Element symbols in this line: {line.elements?.join(', ')}</div>
        </>
      )}
      wrongVerdictText={`Expected: ${blankedWords.join(', ')}`}
      verdictExtra={line && <div className="text-sm text-gray-400">{line.text}</div>}
      inputHint="Name the blanked elements (comma-separated):"
      inputPlaceholder={`${blankedWords.length} element${blankedWords.length > 1 ? 's' : ''}...`}
      inputAriaLabel="Missing elements"
      inputClassName="w-full bg-port-bg border border-port-border rounded px-4 py-2.5 text-white placeholder-gray-600 focus:border-port-accent focus:outline-hidden"
      nextLabel={session.idx + 1 < lines.length ? 'Next' : 'Finish'}
      onBack={onBack}
      onCheck={check}
    />
  );
}
