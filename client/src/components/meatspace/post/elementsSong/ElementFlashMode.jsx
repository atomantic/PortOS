import { shuffle } from '../../../../../../server/lib/arrayUtils.js';
import { useState } from 'react';
import { selectElementFlashDeck } from './elementsData';
import useTypedQuizSession from './useTypedQuizSession';
import TypedQuizShell from './TypedQuizShell';

// =============================================================================
// ELEMENT FLASH MODE
// =============================================================================

const mapElementFlashResult = r => ({
  correct: r.correct, element: r.element, expected: r.expected, answered: r.answered, ...(r.retry ? { retry: true } : {}),
});

export default function ElementFlashMode({ item, mastery, onBack, onComplete }) {
  const elementMap = item.content?.elementMap || {};

  // Own the queue for this mounted practice session so answers can schedule
  // retries without reshuffling the current question on each keystroke.
  const [questions, setQuestions] = useState(() =>
    // Mix weak unmastered elements with a 20% maintenance share of mastered elements, then interleave the deck.
    shuffle(selectElementFlashDeck(elementMap, mastery, 15)).map(([symbol, info]) => {
      const askSymbol = Math.random() > 0.5;
      return askSymbol
        ? { prompt: info.name, expected: symbol, element: symbol, label: 'What symbol?' }
        : { prompt: `${symbol} (${info.atomicNumber})`, expected: info.name, element: symbol, label: 'What element?' };
    }),
  );

  const session = useTypedQuizSession({
    itemId: item.id, mode: 'element-flash', totalCount: questions.length, mapResult: mapElementFlashResult, onComplete,
  });

  const q = session.isDone ? null : questions[session.idx];
  const missed = session.isDone ? session.results.filter(r => !r.correct) : [];

  function check(skipped = false) {
    session.submit((rawAnswer) => {
      const isCorrect = !skipped && rawAnswer.trim().toLowerCase() === q.expected.toLowerCase();
      // Corrective feedback now, retrieval after three other questions. Each
      // target gets at most two retries; the whole practice stays under 45 turns.
      if (!isCorrect && (q.retry || 0) < 2) {
        setQuestions(previous => {
          const deck = [...previous];
          const alternatives = previous.filter(candidate => candidate.element !== q.element);
          if (!alternatives.length) return deck;
          const gap = 3;
          const missing = Math.max(0, gap - (deck.length - session.idx - 1));
          if (deck.length + missing + 1 > 45) return deck;
          for (let i = 0; i < missing; i++) deck.push({ ...alternatives[i % alternatives.length], retry: 2 });
          deck.splice(session.idx + gap + 1, 0, { ...q, retry: (q.retry || 0) + 1 });
          return deck;
        });
      }
      return { correct: isCorrect, expected: q.expected, answered: rawAnswer.trim(), element: q.element, retry: q.retry > 0 };
    });
  }

  return (
    <TypedQuizShell
      session={session}
      totalCount={questions.length}
      title="Element Flash"
      completeTitle="Element Flash Complete"
      subtitle="Missed pairs return after other questions for another recall attempt. Up to 45 questions; unfinished learning carries into future practice."
      progressLabel="Element flash question progress"
      progressValueText={`Question ${session.idx + 1} of ${questions.length}`}
      cardClassName="p-8 text-center"
      prompt={q && (<><div className="text-3xl font-bold text-white mb-2">{q.prompt}</div><div className="text-gray-500 text-sm">{q.label}</div></>)}
      verdict={q && (
        <div className={`mt-6 text-lg font-medium ${session.showResult === 'correct' ? 'text-port-success' : 'text-port-error'}`}>
          {session.showResult === 'correct' ? 'Correct!' : `Answer: ${q.expected}. Study this pairing before continuing.`}
        </div>
      )}
      inputPlaceholder="..."
      inputAriaLabel="Your answer"
      inputAutoComplete="off"
      inputClassName="mt-6 w-48 bg-port-bg border border-port-border rounded-lg px-4 py-2.5 text-white text-center text-lg placeholder-gray-600 focus:border-port-accent focus:outline-none"
      nextLabel="Next"
      completionExtra={missed.length > 0 && (
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <h3 className="text-sm font-medium text-gray-400 mb-3">Missed</h3>
          <div className="grid grid-cols-2 gap-2">
            {missed.map((r, i) => (
              <div key={i} className="text-xs bg-port-bg rounded p-2">
                <span className="text-port-error">{r.answered || '?'}</span>
                <span className="text-gray-500 mx-1">&rarr;</span>
                <span className="text-port-success">{r.expected}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      onBack={onBack}
      onCheck={check}
    />
  );
}
