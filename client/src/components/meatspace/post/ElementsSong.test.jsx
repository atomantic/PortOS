import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import ElementsSong, { elementMasteryProgress, recommendedElementsMode, selectElementFlashDeck } from './ElementsSong';

// The Flash Cards study mode (issue #2480) is a flip-to-reveal study surface —
// distinct from the Element Flash recall test — self-ratings are exposure, not
// retrieval evidence. These tests pin that the mode is offered, a card flips +
// self-rates locally, and completing the deck submits an activity-only
// `mode: 'element-study'` event.

const submitMemoryPractice = vi.fn(() => Promise.resolve({ mastery: { overallPct: 10, chunks: {}, elements: {} } }));
const attestMemoryMastery = vi.fn(() => Promise.resolve({
  mastery: { overallPct: 100, chunks: {}, elements: {}, retention: { status: 'attested', spotCheckAt: '2026-09-01T00:00:00.000Z' } },
}));

vi.mock('../../../services/apiMeatspace.js', () => ({
  submitMemoryPractice: (...args) => submitMemoryPractice(...args),
  getMemoryMastery: () => Promise.resolve(null),
  getMemoryItem: () => Promise.resolve(null),
  attestMemoryMastery: (...args) => attestMemoryMastery(...args),
}));

// The RapidReader modal pulls in browser-only APIs; the study flow never opens
// it, so stub it out to keep the render lightweight.
vi.mock('../../RapidReader', () => ({ RapidReaderModal: () => null }));

const item = {
  id: 'elements-song',
  title: 'The Elements Song',
  content: {
    lines: [],
    chunks: [],
    elementMap: {
      H: { name: 'Hydrogen', atomicNumber: 1 },
      He: { name: 'Helium', atomicNumber: 2 },
    },
  },
  mastery: { overallPct: 0, chunks: {}, elements: {} },
};

const settle = () => act(async () => {});

// The practice mode is URL-driven — PostTab owns the route and feeds it back as
// the `mode` prop (issue #3249). This stands in for that routing so the tests
// can drive a mode by clicking its card, exactly as a user does.
function RoutedElementsSong(props) {
  const [mode, setMode] = useState(null);
  return (
    <ElementsSong
      {...props}
      mode={mode}
      onSelectMode={setMode}
      onExitMode={() => setMode(null)}
    />
  );
}

beforeEach(() => {
  submitMemoryPractice.mockClear();
  attestMemoryMastery.mockClear();
});

describe('ElementsSong — Flash Cards study mode', () => {
  it('offers a Flash Cards study mode alongside the recall test', async () => {
    render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();
    expect(screen.getByText('Flash Cards')).toBeInTheDocument();
    expect(screen.getByText('Study element name ↔ symbol pairings')).toBeInTheDocument();
    // The recall test is still present — study augments, it doesn't replace.
    expect(screen.getByText('Element Flash')).toBeInTheDocument();
  });

  it('flips a card to reveal the pairing, then records the deck as exposure', async () => {
    render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();

    fireEvent.click(screen.getByText('Flash Cards'));
    await settle();

    // Two elements → a 2-card deck. Reveal + rate each card.
    for (let i = 0; i < 2; i++) {
      // Reveal the hidden face (the explicit Reveal button under the card).
      fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
      await settle();
      // Self-rate: mark the first known, the second not-known, so the submitted
      // results carry a mix of correct flags.
      fireEvent.click(screen.getByText(i === 0 ? 'Got It' : 'Study Again'));
      await settle();
    }

    // Completion screen → persist the study reps.
    fireEvent.click(screen.getByText('Save Progress'));
    await settle();

    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    const [id, payload] = submitMemoryPractice.mock.calls[0];
    expect(id).toBe('elements-song');
    expect(payload.mode).toBe('element-study');
    expect(payload.results).toEqual([]);
  });

  it('records a finished deck on its own and never records it twice', async () => {
    render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();

    fireEvent.click(screen.getByText('Flash Cards'));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
    fireEvent.click(screen.getByText('Got It'));
    await settle();
    // One card left: leaving here must record nothing.
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
    fireEvent.click(screen.getByText('Got It'));
    await settle();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Save Progress'));
    await settle();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
  });

  it('saves the deck before continuing the daily routine', async () => {
    const onContinue = vi.fn();
    render(<RoutedElementsSong item={item} onBack={() => {}} onContinue={onContinue} />);
    await settle();

    fireEvent.click(screen.getByText('Flash Cards'));
    for (let i = 0; i < 2; i++) {
      fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
      fireEvent.click(screen.getByText('Got It'));
    }

    fireEvent.click(screen.getByText("Continue Today's Routine"));
    await settle();

    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe('ElementsSong — routed practice modes (issue #3249)', () => {
  it('enters a mode via the mode prop alone, with no click — a cold deep link', async () => {
    render(<ElementsSong item={item} mode="element-flash" onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} />);
    await settle();
    // The recall quiz is running, not the mode picker.
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(screen.queryByText('Periodic Table')).not.toBeInTheDocument();
  });

  it('reports mode selection to the router instead of holding it in local state', async () => {
    const onSelectMode = vi.fn();
    render(<ElementsSong item={item} mode={null} onSelectMode={onSelectMode} onExitMode={() => {}} onBack={() => {}} />);
    await settle();
    fireEvent.click(screen.getByText('Element Flash'));
    await settle();
    expect(onSelectMode).toHaveBeenCalledWith('element-flash');
    // Nothing entered locally — the URL is the source of truth, so the picker
    // is still rendered until the router feeds `mode` back in.
    expect(screen.getByText('Periodic Table')).toBeInTheDocument();
  });

  it('leads with Practice above the Periodic Table, flagging the recommended mode', async () => {
    const { container } = render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent);
    expect(headings.indexOf('Practice')).toBeLessThan(headings.indexOf('Periodic Table'));
    // Nothing practiced yet → Flash Cards is the "Start here" entry point.
    const startHere = screen.getByText('Start here');
    expect(startHere.closest('button').textContent).toContain('Flash Cards');
  });
});

describe('ElementsSong mastery display', () => {
  it('distinguishes one-answer accuracy from confirmed mastery', async () => {
    const learningItem = {
      ...item,
      content: {
        ...item.content,
        lines: [{ text: 'Hydrogen and helium', elements: ['H', 'He'] }],
        chunks: [{ id: 'verse-1', label: 'Verse 1', lineRange: [0, 0] }],
      },
      mastery: {
        overallPct: 0,
        chunks: {},
        elements: { H: { attempts: 1, correct: 1, recent: [1] } },
      },
    };

    render(<ElementsSong item={learningItem} mode={null} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} />);
    await settle();

    expect(screen.getByText('0 / 2 elements mastered')).toBeInTheDocument();
    expect(screen.getByText('Mastery becomes durable after 3 checks at 80%+ accuracy')).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByText('H'));
    expect(screen.getAllByText('Learning')).toHaveLength(2); // legend + tooltip status
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('(1/1 recent)')).toBeInTheDocument();
  });

  it('offers an explicit attestation and explains its one future spot check', async () => {
    render(<ElementsSong item={item} mode={null} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'I already know this' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, I know these' }));
    await settle();
    expect(attestMemoryMastery).toHaveBeenCalledWith('elements-song', { silent: true });
    expect(screen.getByText('Mastery attested')).toBeInTheDocument();
    expect(screen.getByText('Removed from routine practice; one surprise spot check will verify it.')).toBeInTheDocument();
    expect(screen.queryByText('Start here')).not.toBeInTheDocument();
  });

  it('uses recent answers for the same decay-aware mastery gate as the server', () => {
    expect(elementMasteryProgress({ attempts: 10, correct: 10, recent: [0, 0, 0] })).toEqual({
      accuracy: 0,
      attempts: 3,
      correct: 0,
      hasRecent: true,
      mastered: false,
    });
    expect(elementMasteryProgress({ attempts: 3, correct: 3 })).toMatchObject({
      accuracy: 1,
      attempts: 3,
      mastered: true,
    });
  });
});

describe('recommendedElementsMode', () => {
  it('sends a never-practiced user to the study deck first', () => {
    expect(recommendedElementsMode({ elements: {}, chunks: {} })).toBe('element-study');
    expect(recommendedElementsMode(null)).toBe('element-study');
    // Zero attempts is "not practiced", not "practiced badly".
    expect(recommendedElementsMode({ elements: { H: { attempts: 0, correct: 0 } } })).toBe('element-study');
  });

  it('sends weak element recall to the recall test', () => {
    expect(recommendedElementsMode({ elements: { H: { attempts: 10, correct: 3 } } })).toBe('element-flash');
    expect(recommendedElementsMode({
      elements: { H: { attempts: 10, correct: 10, recent: [0, 0, 0] } },
    })).toBe('element-flash');
  });

  it('sends solid elements but weak verses to the lyrics drill', () => {
    const mastery = {
      elements: { H: { attempts: 10, correct: 9 } },
      chunks: { v1: { attempts: 10, correct: 4 } },
    };
    expect(recommendedElementsMode(mastery)).toBe('fill-blank');
    // Elements solid but verses never attempted → still the lyrics drill.
    expect(recommendedElementsMode({ elements: { H: { attempts: 10, correct: 9 } }, chunks: {} })).toBe('fill-blank');
  });

  it('falls back to the recall test as maintenance once everything is solid', () => {
    expect(recommendedElementsMode({
      elements: { H: { attempts: 10, correct: 9 } },
      chunks: { v1: { attempts: 10, correct: 9 } },
    })).toBe('element-flash');
  });

  it('does not recommend routine practice while mastery awaits or has passed its spot check', () => {
    expect(recommendedElementsMode({ retention: { status: 'attested' }, elements: {}, chunks: {} })).toBeNull();
    expect(recommendedElementsMode({ retention: { status: 'mastered' }, elements: {}, chunks: {} })).toBeNull();
  });
});

describe('ElementsSong — Element Flash recall test', () => {
  it('advances to the next question when Enter is pressed after a result is shown', async () => {
    render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();

    fireEvent.click(screen.getByText('Element Flash'));
    await settle();

    // 2 elements → a 2-question quiz.
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    // Answer + submit with Enter from the input → the result is shown and the
    // input unmounts (replaced by the "Next" button).
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();
    expect(screen.getByText('Next')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    // A second Enter (now caught by the window listener, since the input is
    // gone) must advance to question 2 rather than doing nothing.
    fireEvent.keyDown(window, { key: 'Enter' });
    await settle();
    expect(screen.getByText('2 / 5')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });

  it('does not hijack Enter fired from a focused button (no double-advance)', async () => {
    render(<RoutedElementsSong item={item} onBack={() => {}} />);
    await settle();

    fireEvent.click(screen.getByText('Element Flash'));
    await settle();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();

    // Enter originating from the focused Next button must be ignored by the
    // window listener — the button's own activation is the single advance, so
    // the window listener firing too would skip a question. (RTL keyDown does
    // not trigger the native click, so the guard working = no advance here.)
    const nextBtn = screen.getByText('Next');
    fireEvent.keyDown(nextBtn, { key: 'Enter' });
    await settle();
    expect(screen.getByText('1 / 5')).toBeInTheDocument();

    // A genuine click on Next still advances exactly once.
    fireEvent.click(nextBtn);
    await settle();
    expect(screen.getByText('2 / 5')).toBeInTheDocument();
  });
});


describe('Element Flash learning cadence', () => {
  it('interleaves a missed pairing with three questions, then saves both retrieval attempts', async () => {
    const deck = { ...item, content: { ...item.content, elementMap: {
      ...item.content.elementMap,
      Li: { name: 'Lithium', atomicNumber: 3 },
      Be: { name: 'Beryllium', atomicNumber: 4 },
    } } };
    render(<ElementsSong item={deck} mode="element-flash" onBack={() => {}} />);
    await settle();
    const current = () => {
      const label = screen.getByText(/What (symbol|element)\?/);
      const prompt = label.previousElementSibling.textContent;
      const [symbol, info] = Object.entries(deck.content.elementMap).find(([sym, info]) =>
        prompt === info.name || prompt.startsWith(`${sym} (`));
      return { symbol, answer: label.textContent === 'What symbol?' ? symbol : info.name };
    };
    const missed = current().symbol;
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(screen.getByText(/Answer: .*Study this pairing/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    for (let i = 0; i < 3; i++) {
      expect(current().symbol).not.toBe(missed);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: current().answer } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    }
    expect(current().symbol).toBe(missed);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: current().answer } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByText('Save Progress'));
    await settle();
    const attempts = submitMemoryPractice.mock.calls[0][1].results;
    expect(attempts).toHaveLength(5);
    expect(attempts.filter(r => r.element === missed).map(r => r.correct)).toEqual([false, true]);
  });

  it('scores completion percentage and totals from first attempts only when retries succeed', async () => {
    const deck = { ...item, content: { ...item.content, elementMap: {
      ...item.content.elementMap,
      Li: { name: 'Lithium', atomicNumber: 3 },
      Be: { name: 'Beryllium', atomicNumber: 4 },
    } } };
    render(<ElementsSong item={deck} mode="element-flash" onBack={() => {}} />);
    await settle();
    const current = () => {
      const label = screen.getByText(/What (symbol|element)\?/);
      const prompt = label.previousElementSibling.textContent;
      const [symbol, info] = Object.entries(deck.content.elementMap).find(([sym, info]) =>
        prompt === info.name || prompt.startsWith(`${sym} (`));
      return { symbol, answer: label.textContent === 'What symbol?' ? symbol : info.name };
    };
    const missed = current().symbol;
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    for (let i = 0; i < 3; i++) {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: current().answer } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    }
    // Retry the missed element and answer it correctly.
    expect(current().symbol).toBe(missed);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: current().answer } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByText('Element Flash Complete')).toBeInTheDocument();
    expect(screen.getByText('75%')).toBeInTheDocument();
    expect(screen.getByText('3 of 4 correct')).toBeInTheDocument();
    expect(screen.queryByText('80%')).not.toBeInTheDocument();
    expect(screen.queryByText('4 of 5 correct')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Save Progress'));
    await settle();
    const attempts = submitMemoryPractice.mock.calls[0][1].results;
    expect(attempts).toHaveLength(5);
    expect(attempts.filter(r => r.retry === true)).toHaveLength(1);
  });

  it('finishes within 45 turns even when every answer is missed', async () => {
    render(<ElementsSong item={item} mode="element-flash" onBack={() => {}} />);
    await settle();
    let turns = 0;
    while (screen.queryByRole('button', { name: 'Skip' }) && turns < 46) {
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      turns++;
    }
    expect(turns).toBeLessThanOrEqual(45);
    expect(screen.getByText('Element Flash Complete')).toBeInTheDocument();
  });
});


it('scopes standalone Element Flash to the first 8 unmastered elements ordered by atomicNumber', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  // Intentionally insert keys out of atomicNumber order (including a tie to test localeCompare).
  const elementMap = {
    E19: { name: 'Example Element 19', atomicNumber: 20 },
    E10: { name: 'Example Element 10', atomicNumber: 11 },
    E0: { name: 'Example Element 0', atomicNumber: 1 },
    E1: { name: 'Example Element 1', atomicNumber: 2 },
    E2: { name: 'Example Element 2', atomicNumber: 3 },
    E3: { name: 'Example Element 3', atomicNumber: 4 },
    E4: { name: 'Example Element 4', atomicNumber: 5 },
    E5: { name: 'Example Element 5', atomicNumber: 6 },
    E6: { name: 'Example Element 6', atomicNumber: 7 },
    E7: { name: 'Example Element 7', atomicNumber: 8 },
    E8: { name: 'Example Element 8', atomicNumber: 9 },
    E9: { name: 'Example Element 9', atomicNumber: 10 },
  };
  try {
    render(<ElementsSong item={{ ...item, content: { ...item.content, elementMap } }} mode="element-flash" onBack={() => {}} />);
    await settle();
    const seen = [];
    for (let i = 0; i < 8; i++) {
      const prompt = screen.getByText('What element?').previousElementSibling.textContent;
      const symbol = prompt.split(' ')[0];
      seen.push(symbol);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: elementMap[symbol].name } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    }
    expect(seen.sort()).toEqual(['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7']);
    expect(screen.getByText('Element Flash Complete')).toBeInTheDocument();
  } finally {
    random.mockRestore();
  }
});

describe('selectElementFlashDeck and ElementFlashMode working set + maintenance share', () => {
  const buildElementMap = (count) => Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`E${i}`, { name: `Example Element ${i}`, atomicNumber: i + 1 }]),
  );

  it('caps unmastered cards to the first 8 by atomicNumber (with symbol tie-breaker) and retains a 20% mastered maintenance share ordered >=24h oldest first', () => {
    const now = new Date('2026-07-10T12:00:00.000Z');
    const elementMap = buildElementMap(25);
    const mastery = {
      elements: {
        // 5 mastered elements with varying ages (E0-E2 are >=24h old; E3-E4 are <24h old).
        E0: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-07-01T00:00:00.000Z', lastPracticed: '2026-07-05T00:00:00.000Z' },
        E1: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-07-02T00:00:00.000Z' }, // falls back to masteredAt
        E2: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-07-03T00:00:00.000Z', lastPracticed: '2026-07-04T00:00:00.000Z' },
        E3: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-07-01T00:00:00.000Z', lastPracticed: '2026-07-10T06:00:00.000Z' },
        E4: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-07-10T08:00:00.000Z', lastPracticed: '2026-07-10T08:00:00.000Z' },
        // Some partially practiced unmastered elements.
        E5: { correct: 1, attempts: 2, recent: [1, 0] },
      },
    };

    const deck = selectElementFlashDeck(elementMap, mastery, 15, now);
    // 8 active unmastered (E5..E12) + 2 mastered maintenance cards (20% of 10) = 10 cards.
    expect(deck).toHaveLength(10);
    const symbols = deck.map(([sym]) => sym);
    const masteredPicked = symbols.filter(sym => ['E0', 'E1', 'E2', 'E3', 'E4'].includes(sym));
    const unmasteredPicked = symbols.filter(sym => !['E0', 'E1', 'E2', 'E3', 'E4'].includes(sym));

    expect(unmasteredPicked.sort()).toEqual(['E10', 'E11', 'E12', 'E5', 'E6', 'E7', 'E8', 'E9']);
    // Exact oldest-first >=24h order among the 2 mastered slots: E1 (July 2 masteredAt), E2 (July 4).
    expect(masteredPicked).toEqual(['E1', 'E2']);
  });

  it('uses symbol localeCompare as tie-breaker when atomicNumber matches and advances the working set after mastery', () => {
    const now = new Date('2026-07-10T12:00:00.000Z');
    const tiedMap = {
      Zb: { name: 'Beta', atomicNumber: 1 },
      Za: { name: 'Alpha', atomicNumber: 1 },
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`X${i}`, { name: `El ${i}`, atomicNumber: i + 2 }])),
    };
    const initial = selectElementFlashDeck(tiedMap, { elements: {} }, 15, now);
    expect(initial.map(([sym]) => sym).sort()).toEqual(['X0', 'X1', 'X2', 'X3', 'X4', 'X5', 'Za', 'Zb']);

    // Once Za, Zb, X0..X5 reach 3 attempts at >=80%, the working set advances to X6..X9.
    const promoted = Object.fromEntries(
      ['Za', 'Zb', 'X0', 'X1', 'X2', 'X3', 'X4', 'X5'].map(sym => [
        sym,
        { correct: 3, attempts: 3, recent: [1, 1, 1], masteredAt: '2026-07-01T00:00:00.000Z', lastPracticed: '2026-07-01T00:00:00.000Z' },
      ]),
    );
    const nextDeck = selectElementFlashDeck(tiedMap, { elements: promoted }, 15, now);
    const nextUnmastered = nextDeck.map(([sym]) => sym).filter(sym => !(sym in promoted));
    expect(nextUnmastered.sort()).toEqual(['X6', 'X7', 'X8', 'X9']);
  });

  it('falls back cleanly when no elements are mastered or when all elements are mastered', () => {
    const now = new Date('2026-07-10T12:00:00.000Z');
    const elementMap = buildElementMap(20);

    const noMastered = selectElementFlashDeck(elementMap, { elements: {} }, 15, now);
    expect(noMastered).toHaveLength(8);
    expect(noMastered.map(([sym]) => sym).sort()).toEqual(['E0', 'E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7']);

    const allMasteredElements = Object.fromEntries(
      Object.keys(elementMap).map((sym, i) => [
        sym,
        {
          correct: 4,
          attempts: 4,
          recent: [1, 1, 1, 1],
          masteredAt: `2026-07-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
          lastPracticed: `2026-07-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
        },
      ]),
    );
    const allMastered = selectElementFlashDeck(elementMap, { elements: allMasteredElements }, 15, now);
    expect(allMastered).toHaveLength(15);
    expect(allMastered[0][0]).toBe('E0');
  });

  it('mixes 20% oldest-practiced mastered elements into ElementFlashMode alongside the 8-element working set', async () => {
    const elementMap = buildElementMap(20);
    const mastery = {
      overallPct: 25,
      chunks: {},
      elements: {
        E0: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-01T00:00:00.000Z', lastPracticed: '2026-06-01T00:00:00.000Z' },
        E1: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-02T00:00:00.000Z', lastPracticed: '2026-06-02T00:00:00.000Z' },
        E2: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-03T00:00:00.000Z', lastPracticed: '2026-06-03T00:00:00.000Z' },
        E3: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-04T00:00:00.000Z', lastPracticed: new Date().toISOString() },
        E4: { correct: 4, attempts: 4, recent: [1, 1, 1, 1], masteredAt: '2026-06-05T00:00:00.000Z', lastPracticed: new Date().toISOString() },
      },
    };
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      render(
        <ElementsSong
          item={{ ...item, content: { ...item.content, elementMap }, mastery }}
          mode="element-flash"
          onBack={() => {}}
        />,
      );
      await settle();

      const seen = [];
      for (let i = 0; i < 10; i++) {
        const prompt = screen.getByText('What element?').previousElementSibling.textContent;
        const symbol = prompt.split(' ')[0];
        seen.push(symbol);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: elementMap[symbol].name } });
        fireEvent.click(screen.getByRole('button', { name: 'Check' }));
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      }

      const masteredSeen = seen.filter(sym => ['E0', 'E1', 'E2', 'E3', 'E4'].includes(sym));
      const unmasteredSeen = seen.filter(sym => !['E0', 'E1', 'E2', 'E3', 'E4'].includes(sym));
      expect(seen).toHaveLength(10);
      expect(unmasteredSeen.sort()).toEqual(['E10', 'E11', 'E12', 'E5', 'E6', 'E7', 'E8', 'E9']);
      expect(masteredSeen.sort()).toEqual(['E0', 'E1']);
    } finally {
      random.mockRestore();
    }
  });
});

describe('ElementsSong — Fill the Lyrics payload attribution', () => {
  it('preserves original line indices across non-element lines and submits chunkId and blanked elements per result', async () => {
    const lyricsItem = {
      ...item,
      content: {
        elementMap: {
          H: { name: 'Hydrogen', atomicNumber: 1 },
          He: { name: 'Helium', atomicNumber: 2 },
          Li: { name: 'Lithium', atomicNumber: 3 },
          Be: { name: 'Beryllium', atomicNumber: 4 },
        },
        lines: [
          { text: 'Intro line with no elements', elements: [] },
          { text: 'Hydrogen, and Helium,', elements: ['H', 'He'] },
          { text: 'Chorus spacer line', elements: [] },
          { text: 'Lithium, Beryllium.', elements: ['Li', 'Be'] },
        ],
        chunks: [
          { id: 'verse-1', label: 'Verse 1', lineRange: [0, 2] },
          { id: 'verse-2', label: 'Verse 2', lineRange: [3, 3] },
        ],
      },
    };

    render(<ElementsSong item={lyricsItem} mode="fill-blank" onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    // Line 1 (original index 1 → verse-1): answer both elements correctly.
    fireEvent.change(screen.getByLabelText('Missing elements'), { target: { value: 'Hydrogen, Helium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await settle();

    // Line 3 (original index 3 → verse-2): skip to verify missed lines still carry chunkId and elements.
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await settle();

    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    const [id, payload] = submitMemoryPractice.mock.calls[0];
    expect(id).toBe('elements-song');
    expect(payload.mode).toBe('fill-blank');
    expect(payload.chunkId).toBeNull();
    expect(payload.results).toEqual([
      {
        correct: true,
        expected: 'Hydrogen, Helium',
        answered: 'Hydrogen, Helium',
        chunkId: 'verse-1',
        elements: ['H', 'He'],
      },
      {
        correct: false,
        expected: 'Lithium, Beryllium',
        answered: '',
        chunkId: 'verse-2',
        elements: ['Li', 'Be'],
      },
    ]);
  });

  it('omits chunkId when no chunk covers the line while still attaching elements', async () => {
    const unchunkedItem = {
      ...item,
      content: {
        ...item.content,
        lines: [{ text: 'Hydrogen and Helium', elements: ['H', 'He'] }],
        chunks: [],
      },
    };

    render(<ElementsSong item={unchunkedItem} mode="fill-blank" onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    fireEvent.change(screen.getByLabelText('Missing elements'), { target: { value: 'Hydrogen, Helium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await settle();

    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    const [, payload] = submitMemoryPractice.mock.calls[0];
    expect(payload.results).toEqual([
      {
        correct: true,
        expected: 'Hydrogen, Helium',
        answered: 'Hydrogen, Helium',
        elements: ['H', 'He'],
      },
    ]);
    expect(Object.hasOwn(payload.results[0], 'chunkId')).toBe(false);
  });
});

describe('ElementsSong answer verdict accessibility', () => {
  const lyricItem = { ...item, content: { ...item.content,
    lines: [
      { text: 'Hydrogen and Helium sing.', elements: ['H', 'He'] },
      { text: 'Hydrogen again.', elements: ['H'] },
    ],
  } };

  it.each([
    ['element-flash', 'Your answer'],
    ['fill-blank', 'Missing elements'],
  ])('%s: focuses a pre-mounted status region holding the verdict, and Enter advances', async (mode, label) => {
    render(<ElementsSong item={lyricItem} mode={mode} onBack={() => {}} />);
    await settle();
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('');

    const input = screen.getByLabelText(label);
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();

    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent(/Answer:|Expected:/);
    expect(document.activeElement).toBe(region);

    fireEvent.keyDown(region, { key: 'Enter', repeat: true });
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    fireEvent.keyDown(region, { key: 'Enter' });
    await settle();
    expect(document.activeElement).toBe(screen.getByLabelText(label));
  });
});

describe('ElementsSong periodic table accessibility (issue #17716)', () => {
  const tableItem = { ...item, content: { ...item.content,
    lines: [{ text: 'Hydrogen sings.', elements: ['H'] }],
    chunks: [{ id: 'v1', label: 'Verse 1', lineRange: [0, 0] }],
  } };

  it('groups the view toggle with accurate aria-pressed state', async () => {
    render(<ElementsSong item={tableItem} mode={null} onSelectMode={() => {}} onBack={() => {}} />);
    await settle();
    const group = screen.getByRole('group', { name: 'Periodic table view' });
    const mastery = within(group).getByRole('button', { name: 'Mastery' });
    const category = within(group).getByRole('button', { name: 'Category' });
    expect(mastery).toHaveAttribute('aria-pressed', 'true');
    expect(category).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(category);
    expect(category).toHaveAttribute('aria-pressed', 'true');
    expect(mastery).toHaveAttribute('aria-pressed', 'false');
  });

  it('renders cells as native buttons named by element, number, category and status', async () => {
    render(<ElementsSong item={tableItem} mode={null} onSelectMode={() => {}} onBack={() => {}} />);
    await settle();
    const cell = screen.getByRole('button', { name: /^Hydrogen, H, atomic number 1, Nonmetal, / });
    expect(cell.tagName).toBe('BUTTON');
    expect(cell).toHaveAttribute('type', 'button');
    expect(cell).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(cell);
    expect(cell).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens the tooltip on focus, dismisses on Escape keeping focus, and stays open while hovered', async () => {
    render(<ElementsSong item={tableItem} mode={null} onSelectMode={() => {}} onBack={() => {}} />);
    await settle();
    const cell = screen.getByRole('button', { name: /^Hydrogen, H,/ });
    act(() => cell.focus());
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(cell);

    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(cell);
      fireEvent.mouseLeave(cell);
      fireEvent.mouseEnter(screen.getByRole('tooltip'));
      act(() => { vi.advanceTimersByTime(500); });
      expect(screen.getByRole('tooltip')).toBeInTheDocument();
      fireEvent.mouseLeave(screen.getByRole('tooltip'));
      act(() => { vi.advanceTimersByTime(500); });
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides unrevealed Learn Mode lyrics from assistive tech until revealed', async () => {
    const learnItem = { ...item, content: { ...item.content,
      lines: [{ text: 'First line.', elements: [] }, { text: 'Second line.', elements: [] }],
      chunks: [{ id: 'v1', label: 'Verse 1', lineRange: [0, 1] }],
    } };
    render(<ElementsSong item={learnItem} mode="learn" onBack={() => {}} />);
    await settle();
    const hidden = screen.getByText('Second line.', { selector: 'div[aria-hidden]' });
    expect(hidden).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('First line.');
    fireEvent.click(screen.getByRole('button', { name: 'Reveal Next Line' }));
    expect(screen.getByText('Second line.', { selector: 'div[aria-hidden]' })).toHaveAttribute('aria-hidden', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Second line.');
  });
});

describe('ElementsSong — gated onPracticeStart and Finish & save', () => {
  it('ElementFlashMode: fires onPracticeStart once on first check and saves only answered items on Finish & save', async () => {
    const onPracticeStart = vi.fn();
    const onContinue = vi.fn();
    submitMemoryPractice
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ mastery: { overallPct: 10, chunks: {}, elements: {} } });

    render(
      <ElementsSong
        item={item}
        mode="element-flash"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={onContinue}
        onPracticeStart={onPracticeStart}
      />,
    );
    await settle();

    expect(onPracticeStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Hydrogen' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    fireEvent.click(finishBtn);
    await settle();

    expect(screen.getByText('Element Flash Complete')).toBeInTheDocument();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    expect(submitMemoryPractice.mock.calls[0][1].mode).toBe('element-flash');
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(1);

    fireEvent.click(screen.getByText("Continue Today's Routine"));
    await settle();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(2);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('FillBlankMode: fires onPracticeStart once on first check and saves only answered items on Finish & save', async () => {
    const onPracticeStart = vi.fn();
    const fillItem = {
      ...item,
      content: {
        ...item.content,
        lines: [
          { text: 'Hydrogen is first', elements: ['H'] },
          { text: 'Helium is second', elements: ['He'] },
        ],
      },
    };
    render(
      <ElementsSong
        item={fillItem}
        mode="fill-blank"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onPracticeStart={onPracticeStart}
      />,
    );
    await settle();

    expect(onPracticeStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Missing elements'), { target: { value: 'Hydrogen' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));
    await settle();

    expect(screen.getByText('Fill the Lyrics Complete')).toBeInTheDocument();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    expect(submitMemoryPractice.mock.calls[0][1].mode).toBe('fill-blank');
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(1);
  });
});

describe('ElementsSong — FillBlankMode and typed-quiz session guards', () => {
  const lyricItem = {
    ...item,
    content: {
      ...item.content,
      lines: [
        { text: 'Hydrogen and Helium sing.', elements: ['H', 'He'] },
        { text: 'Hydrogen again.', elements: ['H'] },
      ],
    },
  };

  it('does not hijack Enter fired from a focused Back, Next, or Finish button in FillBlankMode', async () => {
    render(<ElementsSong item={lyricItem} mode="fill-blank" onBack={() => {}} onExitMode={() => {}} />);
    await settle();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    const input1 = screen.getByLabelText('Missing elements');
    fireEvent.change(input1, { target: { value: 'Hydrogen, Helium' } });
    fireEvent.keyDown(input1, { key: 'Enter' });
    await settle();

    const nextBtn = screen.getByRole('button', { name: 'Next' });
    const backBtn = screen.getByRole('button', { name: 'Back' });
    fireEvent.keyDown(nextBtn, { key: 'Enter' });
    fireEvent.keyDown(backBtn, { key: 'Enter' });
    await settle();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    fireEvent.click(nextBtn);
    await settle();
    expect(screen.getByText('2 / 2')).toBeInTheDocument();

    const input2 = screen.getByLabelText('Missing elements');
    fireEvent.change(input2, { target: { value: 'Hydrogen' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    await settle();

    const finishBtn = screen.getByRole('button', { name: 'Finish' });
    fireEvent.keyDown(finishBtn, { key: 'Enter' });
    await settle();
    expect(screen.getByText('2 / 2')).toBeInTheDocument();

    fireEvent.click(finishBtn);
    await settle();
    expect(screen.getByText('Fill the Lyrics Complete')).toBeInTheDocument();
  });

  it('renders 0% instead of NaN% when FillBlankMode opens with zero eligible lines', async () => {
    const emptyLinesItem = {
      ...item,
      content: {
        ...item.content,
        lines: [{ text: 'Instrumental intro', elements: [] }],
      },
    };
    const onExitMode = vi.fn();
    render(<ElementsSong item={emptyLinesItem} mode="fill-blank" onBack={() => {}} onExitMode={onExitMode} />);
    await settle();

    expect(screen.getByText('Fill the Lyrics Complete')).toBeInTheDocument();
    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.queryByText('NaN%')).not.toBeInTheDocument();
    expect(screen.getByText('0 of 0 lines correct')).toBeInTheDocument();
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onExitMode).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['fill-blank', 'Missing elements', 'Finish', 'Fill the Lyrics Complete'],
    ['element-flash', 'Your answer', 'Next', 'Element Flash Complete'],
  ])('%s: ignores repeat submit calls before advancing so only one result is recorded', async (mode, inputLabel, advanceLabel, completeHeading) => {
    const singleItem = {
      ...item,
      content: {
        ...item.content,
        lines: [{ text: 'Hydrogen again.', elements: ['H'] }],
        elementMap: { H: { name: 'Hydrogen', atomicNumber: 1 } },
      },
    };
    render(<ElementsSong item={singleItem} mode={mode} onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    const input = screen.getByLabelText(inputLabel);
    const skipBtn = screen.getByRole('button', { name: 'Skip' });
    // Trigger two submits in the same turn before React unmounts the controls.
    act(() => {
      skipBtn.click();
      skipBtn.click();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();

    fireEvent.click(screen.getByRole('button', { name: advanceLabel }));
    await settle();
    expect(screen.getByText(completeHeading)).toBeInTheDocument();

    fireEvent.click(screen.getByText('Save Progress'));
    await settle();
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(1);
  });

  it.each([
    ['fill-blank', 'Missing elements'],
    ['element-flash', 'Your answer'],
  ])('%s: ignores Cmd/Ctrl/Alt+Enter chords while preserving plain Enter advance', async (mode, inputLabel) => {
    render(<ElementsSong item={lyricItem} mode={mode} onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    const input = screen.getByLabelText(inputLabel);
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();

    const region = screen.getByRole('status');
    expect(document.activeElement).toBe(region);

    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      fireEvent.keyDown(region, { key: 'Enter', ...modifiers });
      fireEvent.keyDown(window, { key: 'Enter', ...modifiers });
      await settle();
      expect(screen.queryByLabelText(inputLabel)).not.toBeInTheDocument();
    }

    fireEvent.keyDown(region, { key: 'Enter' });
    await settle();
    expect(screen.getByLabelText(inputLabel)).toBeInTheDocument();
  });

  it.each([
    ['fill-blank', 'Missing elements'],
    ['element-flash', 'Your answer'],
  ])('%s: ignores Enter while an aria-modal dialog is open even before focus moves into it', async (mode, inputLabel) => {
    render(<ElementsSong item={lyricItem} mode={mode} onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    const input = screen.getByLabelText(inputLabel);
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();

    const region = screen.getByRole('status');
    expect(document.activeElement).toBe(region);

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      // Focus is still on the quiz verdict region behind the modal.
      fireEvent.keyDown(region, { key: 'Enter' });
      fireEvent.keyDown(window, { key: 'Enter' });
      await settle();
      expect(screen.queryByLabelText(inputLabel)).not.toBeInTheDocument();
    } finally {
      modal.remove();
    }

    // Once the modal closes, plain Enter advances again.
    fireEvent.keyDown(region, { key: 'Enter' });
    await settle();
    expect(screen.getByLabelText(inputLabel)).toBeInTheDocument();
  });

  it.each([
    ['fill-blank', 'Missing elements'],
    ['element-flash', 'Your answer'],
  ])('%s: ignores Enter from custom interactive ARIA roles and application widgets', async (mode, inputLabel) => {
    render(<ElementsSong item={lyricItem} mode={mode} onBack={() => {}} onExitMode={() => {}} />);
    await settle();

    const input = screen.getByLabelText(inputLabel);
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      for (const role of ['button', 'link', 'menuitem', 'tab', 'application']) {
        const el = document.createElement('div');
        el.setAttribute('role', role);
        const child = document.createElement('span');
        el.appendChild(child);
        host.appendChild(el);

        fireEvent.keyDown(el, { key: 'Enter' });
        fireEvent.keyDown(child, { key: 'Enter' });
        await settle();
        expect(screen.queryByLabelText(inputLabel)).not.toBeInTheDocument();
      }
    } finally {
      host.remove();
    }

    fireEvent.keyDown(screen.getByRole('status'), { key: 'Enter' });
    await settle();
    expect(screen.getByLabelText(inputLabel)).toBeInTheDocument();
  });
});
