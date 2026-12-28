import useTypedQuizSession from './useTypedQuizSession';
import TypedQuizShell from './TypedQuizShell';

// =============================================================================
// FILL BLANK MODE (lyrics-specific)
// =============================================================================

function blankLineElements(line, elementMap) {
  const blankedWords = [];
  const display = line.text.split(/\s+/).map(w => {
    const clean = w.toLowerCase().replace(/[,.\s]/g, '');
    for (const [sym, info] of Object.entries(elementMap)) {
      if (info.name.toLowerCase() === clean && line.elements?.includes(sym)) {
        blankedWords.push(info.name);
        return '________';
      }
    }
    return w;
  }).join(' ');
  return { display, blankedWords };
}

export default function FillBlankMode({ item, onBack, onComplete }) {
  const lines = (item.content?.lines || []).filter(l => l.elements?.length > 0);
  const elementMap = item.content?.elementMap || {};

  const session = useTypedQuizSession({ itemId: item.id, mode: 'fill-blank', totalCount: lines.length, onComplete });

  const line = session.isDone ? null : lines[session.idx];
  const { display, blankedWords } = line ? blankLineElements(line, elementMap) : { display: '', blankedWords: [] };

  function check(skipped = false) {
    session.submit((rawAnswer) => {
      const userWords = skipped ? [] : rawAnswer.split(',').map(w => w.trim().toLowerCase());
      const expectedWords = blankedWords.map(w => w.toLowerCase());
      return {
        correct: expectedWords.every((ew, i) => userWords[i] === ew),
        expected: blankedWords.join(', '),
        answered: skipped ? '' : rawAnswer,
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
      verdict={line && (
        <div className="space-y-2 mt-4">
          <div className={`text-sm ${session.showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
            {session.showResult === 'correct' ? 'Correct!' : `Expected: ${blankedWords.join(', ')}`}
          </div>
          <div className="text-sm text-gray-400">{line.text}</div>
        </div>
      )}
      inputHint="Name the blanked elements (comma-separated):"
      inputPlaceholder={`${blankedWords.length} element${blankedWords.length > 1 ? 's' : ''}...`}
      inputAriaLabel="Missing elements"
      inputClassName="w-full bg-port-bg border border-port-border rounded px-4 py-2.5 text-white placeholder-gray-600 focus:border-port-accent focus:outline-none"
      nextLabel={session.idx + 1 < lines.length ? 'Next' : 'Finish'}
      onBack={onBack}
      onCheck={check}
    />
  );
}
