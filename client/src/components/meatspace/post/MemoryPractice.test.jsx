import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { awaitEnabled } from '../../../test/enabledBarrier.js';
import { MemoryRouter } from '../../../lib/router/index.js';
import MemoryPractice, {
  fuzzyMatch,
  generateHint,
  findChunkForLine,
  checkFillBlank,
  checkSequenceAnswer,
  checkSpeedRunAnswer,
  checkSpacedAnswer,
} from './MemoryPractice';
import { memoryPracticeSchema } from '../../../../../server/lib/post/postValidation.js';
import { formatSequenceGraduatedHint } from '../../../../../server/lib/post/postMemoryText.js';

const { submitMemoryPractice, getChunkMastery, getMemoryItem, attestMemoryMastery } = vi.hoisted(() => ({
  submitMemoryPractice: vi.fn(),
  getChunkMastery: vi.fn(),
  getMemoryItem: vi.fn(),
  attestMemoryMastery: vi.fn(),
}));

vi.mock('../../../services/apiMeatspace.js', () => ({
  submitMemoryPractice,
  getChunkMastery,
  getMemoryItem,
  attestMemoryMastery,
}));
const { getTrack } = vi.hoisted(() => ({ getTrack: vi.fn() }));
vi.mock('../../../services/apiTracks.js', () => ({ getTrack, trackAudioUrl: name => `/data/music/${name}` }));

beforeEach(() => {
  vi.clearAllMocks();
  submitMemoryPractice.mockResolvedValue({ mastery: {} });
  getChunkMastery.mockResolvedValue([]);
  getMemoryItem.mockResolvedValue(null);
  attestMemoryMastery.mockResolvedValue({
    mastery: {
      overallPct: 100,
      chunks: { 'example-chunk': { correct: 0, attempts: 0, masteredAt: '2026-08-01T00:00:00.000Z', masterySource: 'attested' } },
      elements: {},
      retention: { status: 'attested' },
    },
  });
});

// Pure-function tests for MemoryPractice's correctness scorers (issue #2102
// gap #2). These decide whether a memorization drill answer counts as
// correct — a silent regression here would mis-grade every spaced-repetition
// / sequence-recall / fill-blank session without failing anywhere visible.

describe('fuzzyMatch', () => {
  const makeWords = (n) => Array.from({ length: n }, (_, i) => `word${i}`);

  it('returns true for an exact match after normalization', () => {
    expect(fuzzyMatch('Hello, World!', 'hello world')).toBe(true);
  });

  it('is case-insensitive and ignores punctuation/extra whitespace', () => {
    // Note: a hyphen is stripped (not replaced with a space), so hyphenated
    // words fuse into one token — this case avoids hyphens to isolate the
    // case/punctuation/whitespace normalization being tested.
    expect(fuzzyMatch("Don't,   Stop!  Believing.", 'dont stop believing')).toBe(true);
  });

  // The issue calls out the 80%-word-match threshold as a specific regression
  // risk — pin the boundary exactly, both just below and exactly at 0.8.
  it('matches exactly AT the 0.8 threshold (boundary is inclusive, >=)', () => {
    const expectedWords = makeWords(100);
    const expected = expectedWords.join(' ');
    // 80 of the 100 expected words present -> 80/100 = 0.8 exactly -> true.
    const input = expectedWords.slice(0, 80).join(' ');
    expect(fuzzyMatch(input, expected)).toBe(true);
  });

  it('fails just BELOW the 0.8 threshold', () => {
    const expectedWords = makeWords(100);
    const expected = expectedWords.join(' ');
    // 79 of the 100 expected words present -> 79/100 = 0.79 -> false.
    const input = expectedWords.slice(0, 79).join(' ');
    expect(fuzzyMatch(input, expected)).toBe(false);
  });

  it('matches just ABOVE the 0.8 threshold', () => {
    const expectedWords = makeWords(100);
    const expected = expectedWords.join(' ');
    // 81 of the 100 expected words present -> 81/100 = 0.81 -> true.
    const input = expectedWords.slice(0, 81).join(' ');
    expect(fuzzyMatch(input, expected)).toBe(true);
  });

  it('fails when word overlap is well below the threshold', () => {
    expect(fuzzyMatch('completely different text', 'the quick brown fox jumps')).toBe(false);
  });

  it('counts each typed word once, so one repeat is not the whole line', () => {
    expect(fuzzyMatch('la', 'la la la la')).toBe(false);
    expect(fuzzyMatch('la la la la', 'La la la, la!')).toBe(true);
  });

  it('does not ask for an ad-lib in brackets', () => {
    expect(fuzzyMatch('paper boats', 'Paper boats (oh, oh, oh)')).toBe(true);
    expect(fuzzyMatch('oh oh oh', 'Paper boats (oh, oh, oh)')).toBe(false);
  });
});

describe('checkFillBlank', () => {
  it('marks correct when every comma-separated word matches its blank in order (case-insensitive)', () => {
    const result = checkFillBlank('Fire, water, earth', ['fire', 'water', 'earth']);
    expect(result).toEqual({ correct: true, expected: 'fire, water, earth', answered: 'Fire, water, earth' });
  });

  it('trims whitespace around each comma-separated answer', () => {
    const result = checkFillBlank('  fire ,  water  , earth ', ['fire', 'water', 'earth']);
    expect(result.correct).toBe(true);
  });

  it('ignores the punctuation around a hidden word', () => {
    expect(checkFillBlank("room, don't, light", ['room?', 'don’t', '(light)']).correct).toBe(true);
  });

  it('marks incorrect when a word is wrong', () => {
    const result = checkFillBlank('fire, wind, earth', ['fire', 'water', 'earth']);
    expect(result.correct).toBe(false);
  });

  it('marks incorrect when fewer answers are given than blanks', () => {
    const result = checkFillBlank('fire, water', ['fire', 'water', 'earth']);
    expect(result.correct).toBe(false);
  });

  it('treats a skipped answer as incorrect with an empty `answered`', () => {
    const result = checkFillBlank('fire, water, earth', ['fire', 'water', 'earth'], true);
    expect(result).toEqual({ correct: false, expected: 'fire, water, earth', answered: '' });
  });
});

describe('checkSequenceAnswer', () => {
  it('marks correct when the typed line fuzzy-matches the expected next line', () => {
    const result = checkSequenceAnswer('the quick brown fox', 'the quick brown fox');
    expect(result).toEqual({ correct: true, expected: 'the quick brown fox', answered: 'the quick brown fox', element: null });
  });

  it('marks incorrect when the typed line does not match', () => {
    const result = checkSequenceAnswer('a totally different line', 'the quick brown fox');
    expect(result.correct).toBe(false);
  });

  it('treats a skipped answer as incorrect with an empty `answered`', () => {
    const result = checkSequenceAnswer('the quick brown fox', 'the quick brown fox', true);
    expect(result).toEqual({ correct: false, expected: 'the quick brown fox', answered: '', element: null });
  });
});

describe('checkSpeedRunAnswer', () => {
  it('marks correct when the typed line matches via isRecallMatch (case, punctuation, and bracketed ad-libs ignored)', () => {
    expect(checkSpeedRunAnswer('paper boats', 'Paper boats! (oh, oh)')).toEqual({
      correct: true,
      expected: 'Paper boats! (oh, oh)',
      answered: 'paper boats',
      element: null,
    });
  });

  it('rejects partial-word answers that do not pass isRecallMatch (no fuzzy relaxation)', () => {
    // 4 of 5 words matches fuzzyMatch (80%), but speed-run requires isRecallMatch.
    expect(checkSpeedRunAnswer('the quick brown fox', 'the quick brown fox jumps').correct).toBe(false);
  });

  it('treats a skipped answer as incorrect with an empty answered string', () => {
    expect(checkSpeedRunAnswer('paper boats', 'Paper boats', true)).toEqual({
      correct: false,
      expected: 'Paper boats',
      answered: '',
      element: null,
    });
  });
});

describe('checkSpacedAnswer', () => {
  it('marks correct when the typed line fuzzy-matches and tags the result with the chunk id', () => {
    const result = checkSpacedAnswer('the quick brown fox', 'the quick brown fox', 'chunk-1');
    expect(result).toEqual({ correct: true, expected: 'the quick brown fox', answered: 'the quick brown fox', chunkId: 'chunk-1' });
  });

  it('marks incorrect when the typed line does not match', () => {
    const result = checkSpacedAnswer('nothing like it', 'the quick brown fox', 'chunk-1');
    expect(result.correct).toBe(false);
    expect(result.chunkId).toBe('chunk-1');
  });

  it('treats a skipped answer as incorrect with an empty `answered`, still tagged with the chunk id', () => {
    const result = checkSpacedAnswer('the quick brown fox', 'the quick brown fox', 'chunk-2', true);
    expect(result).toEqual({ correct: false, expected: 'the quick brown fox', answered: '', chunkId: 'chunk-2' });
  });
});

describe('generateHint', () => {
  const text = 'the quick brown fox';

  it('hintLevel 0 shows first letter + underscores for each word, preserving trailing punctuation', () => {
    expect(generateHint('the quick, brown fox.', 0)).toBe('t__ q____, b____ f__.');
  });

  it('hintLevel 0 leaves single-character words and standalone punctuation untouched', () => {
    expect(generateHint('a b cat — ...', 0)).toBe('a b c__ — ...');
  });

  it('hintLevel 0 masks remaining letters of contractions and hyphenated words while preserving punctuation', () => {
    const compoundLine = "I don't miss a well-known line, I'm sure!";
    expect(generateHint(compoundLine, 0)).toBe("I d__'_ m___ a w___-_____ l___, I'_ s___!");
    expect(generateHint(compoundLine, 0)).toBe(formatSequenceGraduatedHint(compoundLine, 0));
  });

  it('hintLevel 1 shows first letter of every other word (0-indexed), blanks the rest', () => {
    expect(generateHint(text, 1)).toBe('t___ ____ b___ ____');
  });

  it('hintLevel 2 shows only the word count', () => {
    expect(generateHint(text, 2)).toBe('(4 words)');
  });

  it('hintLevel 3 (or above) shows no hint at all', () => {
    expect(generateHint(text, 3)).toBeNull();
    expect(generateHint(text, 4)).toBeNull();
  });

  it('defaults omitted hintLevel to level 0 and matches formatSequenceGraduatedHint across all levels', () => {
    expect(generateHint('the quick, brown fox.')).toBe('t__ q____, b____ f__.');
    for (const level of [undefined, 0, 1, 2, 3]) {
      expect(generateHint('the quick, brown fox.', level)).toBe(formatSequenceGraduatedHint('the quick, brown fox.', level));
    }
  });
});

describe('findChunkForLine', () => {
  const item = {
    content: {
      chunks: [
        { id: 'chunk-a', lineRange: [0, 2] },
        { id: 'chunk-b', lineRange: [3, 5] },
      ],
    },
  };

  it('finds the chunk containing the start of a line range', () => {
    expect(findChunkForLine(item, 0)).toBe('chunk-a');
  });

  it('finds the chunk containing the end of a line range (inclusive boundary)', () => {
    expect(findChunkForLine(item, 2)).toBe('chunk-a');
  });

  it('finds the next chunk right after the previous one ends', () => {
    expect(findChunkForLine(item, 3)).toBe('chunk-b');
  });

  it('returns null when the line index is outside every chunk range', () => {
    expect(findChunkForLine(item, 99)).toBeNull();
  });

  it('returns null when there are no chunks', () => {
    expect(findChunkForLine({ content: {} }, 0)).toBeNull();
  });
});

describe('MemoryPractice daily routine actions', () => {
  it('allows a user to attest mastery and shows the future verification state', async () => {
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'An example line.' }],
        chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 0] }],
      },
      mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
    };
    const view = render(<MemoryPractice itemId={item.id} item={item} mode={null} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'I already know this' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, I know this' }));
    await waitFor(() => expect(attestMemoryMastery).toHaveBeenCalledWith('example-memory', { silent: true }));
    expect(screen.getByText('Mastery attested')).toBeInTheDocument();
    expect(screen.getByText('One future spot check will verify this permanently.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Chunk Mastery'));
    expect(screen.getByText('100%')).toBeInTheDocument();

    const attestedMastery = (await attestMemoryMastery.mock.results[0].value).mastery;
    const attestedItem = { ...item, mastery: attestedMastery };
    getMemoryItem.mockResolvedValue(attestedItem);
    view.unmount();
    render(<MemoryPractice itemId={item.id} item={item} mode={null} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('Mastery attested')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'I already know this' })).not.toBeInTheDocument();
  });

  it('waits for progress to save before continuing from a completed lesson', async () => {
    let resolveSave;
    submitMemoryPractice.mockImplementation(() => new Promise(resolve => { resolveSave = resolve; }));
    const onContinue = vi.fn();
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'An example line.' }],
        chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 0] }],
      },
    };

    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode="learn"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={onContinue}
      />
    );

    fireEvent.click(screen.getByText('Complete'));
    fireEvent.click(screen.getByText("Continue Today's Routine"));

    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice.mock.calls[0][1]).toMatchObject({
      mode: 'learn',
      chunkId: null,
      results: [],
    });
    expect(onContinue).not.toHaveBeenCalled();

    await act(async () => resolveSave({ mastery: {} }));
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('records a finished lesson when the done screen appears, once, even after Save', async () => {
    const onBack = vi.fn();
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'An example line.' }],
        chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 0] }],
      },
    };

    render(
      <React.StrictMode>
        <MemoryPractice itemId={item.id} item={item} mode="learn" onSelectMode={() => {}} onExitMode={() => {}} onBack={onBack} onContinue={() => {}} />
      </React.StrictMode>
    );
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Complete'));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText('Save Progress'));
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
  });

  it('stays on the result screen when saving fails and allows a retry', async () => {
    submitMemoryPractice.mockRejectedValueOnce(new Error('offline'));
    submitMemoryPractice.mockRejectedValueOnce(new Error('still offline'));
    const onContinue = vi.fn();
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'An example line.' }],
        chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 0] }],
      },
    };

    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode="learn"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={onContinue}
      />
    );

    fireEvent.click(screen.getByText('Complete'));

    // The save starts on its own when the done screen appears and surfaces its failure there.
    expect((await screen.findByRole('alert')).textContent).toBe('offline');
    expect(submitMemoryPractice).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Continue Today's Routine"));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(2));
    expect(onContinue).not.toHaveBeenCalled();
    await awaitEnabled(() => screen.getByText("Continue Today's Routine"));

    submitMemoryPractice.mockResolvedValueOnce({ mastery: {} });
    fireEvent.click(screen.getByText("Continue Today's Routine"));
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('waits for the final spaced-repetition chunk save before continuing', async () => {
    let resolveSave;
    submitMemoryPractice.mockImplementation(() => new Promise(resolve => { resolveSave = resolve; }));
    getChunkMastery.mockResolvedValue([{
      id: 'example-chunk',
      label: 'Example Chunk',
      lineRange: [0, 0],
      accuracy: 0,
      hintLevel: 0,
    }]);
    const onContinue = vi.fn();
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'An example line.' }],
        chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 0] }],
      },
    };

    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode="spaced"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={onContinue}
      />
    );

    const input = await screen.findByPlaceholderText('Type the line...');
    fireEvent.change(input, { target: { value: 'An example line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));

    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByText("Continue Today's Routine"));
    expect(onContinue).not.toHaveBeenCalled();

    await act(async () => resolveSave({ mastery: {} }));
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('hides hints by default, reveals them on opt-in, resets per line, and disables them during a due recall check', async () => {
    getChunkMastery.mockResolvedValue([{ id: 'chunk-a', label: 'Chunk A', lineRange: [0, 1], accuracy: 10, hintLevel: 0 }]);
    const item = (retention) => ({
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'First line.' }, { text: 'Second line.' }],
        chunks: [{ id: 'chunk-a', label: 'Chunk A', lineRange: [0, 1] }],
      },
      mastery: { overallPct: 100, chunks: {}, elements: {}, retention },
    });

    // Due recall check (spotCheckDue): no hint text, no "Show hint" button, no hintUsed.
    const { unmount: unmountSpot } = render(
      <MemoryPractice
        itemId="example-memory"
        item={item({ status: 'mastered', spotCheckAt: '2000-01-01T00:00:00.000Z', spotCheckCompletedAt: null })}
        mode="spaced"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={() => {}}
      />
    );
    const spotInput = await screen.findByPlaceholderText('Type the line...');
    expect(screen.getByText(/Hint level:/).textContent).toBe('Hint level: None');
    expect(screen.queryByRole('button', { name: 'Show hint' })).not.toBeInTheDocument();
    expect(screen.queryByText(generateHint('First line.', 0))).not.toBeInTheDocument();
    fireEvent.change(spotInput, { target: { value: 'First line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));
    fireEvent.change(await screen.findByPlaceholderText('Type the line...'), { target: { value: 'Second line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(await screen.findByText('Save Progress'));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice.mock.calls[0][1].results.every(r => !('hintUsed' in r))).toBe(true);
    unmountSpot();

    // Learning mode: hint hidden by default; revealing on line 1 stamps hintUsed only on line 1,
    // then advancing to line 2 hides the hint again so unaided line 2 omits hintUsed.
    submitMemoryPractice.mockClear();
    const { unmount: unmountLearning } = render(
      <MemoryPractice
        itemId="example-memory"
        item={item({ status: 'learning' })}
        mode="spaced"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={() => {}}
      />
    );
    const line1Input = await screen.findByPlaceholderText('Type the line...');
    expect(screen.getByText(/Hint level:/).textContent).toBe('Hint level: Full');
    const line1Hint = generateHint('First line.', 0);
    const line2Hint = generateHint('Second line.', 0);
    expect(screen.queryByText(line1Hint)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show hint' }));
    expect(screen.getByText(line1Hint)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show hint' })).not.toBeInTheDocument();

    fireEvent.change(line1Input, { target: { value: 'First line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));

    const line2Input = await screen.findByPlaceholderText('Type the line...');
    expect(screen.queryByText(line2Hint)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show hint' })).toBeInTheDocument();

    fireEvent.change(line2Input, { target: { value: 'Second line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));

    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const submittedResults = submitMemoryPractice.mock.calls[0][1].results;
    expect(submittedResults).toHaveLength(2);
    expect(submittedResults[0].hintUsed).toBe(true);
    expect('hintUsed' in submittedResults[1]).toBe(false);
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 correct')).toBeInTheDocument();
    expect(screen.getByText('1 hinted answer excluded from score')).toBeInTheDocument();
    unmountLearning();
  });

  it('omits the Show hint button when chunk hintLevel is 3 (no hints)', async () => {
    getChunkMastery.mockResolvedValue([{ id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0], accuracy: 95, hintLevel: 3 }]);
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'Mastered line.' }],
        chunks: [{ id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0] }],
      },
      mastery: { overallPct: 95, chunks: {}, elements: {}, retention: { status: 'learning' } },
    };
    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode="spaced"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={() => {}}
      />
    );
    await screen.findByPlaceholderText('Type the line...');
    expect(screen.getByText(/Hint level:/).textContent).toBe('Hint level: None');
    expect(screen.queryByRole('button', { name: 'Show hint' })).not.toBeInTheDocument();
  });

  it('times each saved chunk on its own, so a spaced run is not counted more than once', async () => {
    const chunks = [
      { id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0] },
      { id: 'chunk-b', label: 'Chunk B', lineRange: [1, 1] },
    ];
    getChunkMastery.mockResolvedValue(chunks.map(chunk => ({ ...chunk, accuracy: 100, hintLevel: 3 })));
    const item = { id: 'example-memory', title: 'Example Memory', content: { lines: [{ text: 'First line.' }, { text: 'Second line.' }], chunks } };
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    submitMemoryPractice.mockClear();
    render(<MemoryPractice itemId={item.id} item={item} mode="spaced" onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} onContinue={() => {}} />);

    for (const [text, at] of [['First line.', 1_060_000], ['Second line.', 1_120_000]]) {
      fireEvent.change(await screen.findByPlaceholderText('Type the line...'), { target: { value: text } });
      fireEvent.click(screen.getByText('Check'));
      now.mockReturnValue(at);
      fireEvent.click(screen.getByText('Next'));
    }
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(2));
    now.mockRestore();
    expect(submitMemoryPractice.mock.calls.map(([, payload]) => payload.totalMs)).toEqual([60_000, 60_000]);
  });

  it('scores a due multi-chunk spot check only after the whole spaced run is finished', async () => {
    getChunkMastery.mockResolvedValue([
      { id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0], accuracy: 100, hintLevel: 3 },
      { id: 'chunk-b', label: 'Chunk B', lineRange: [1, 1], accuracy: 100, hintLevel: 3 },
    ]);
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'First line.' }, { text: 'Second line.' }],
        chunks: [
          { id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0] },
          { id: 'chunk-b', label: 'Chunk B', lineRange: [1, 1] },
        ],
      },
      mastery: {
        overallPct: 100,
        chunks: {},
        elements: {},
        retention: { status: 'mastered', spotCheckAt: '2000-01-01T00:00:00.000Z', spotCheckCompletedAt: null },
      },
    };

    render(<MemoryPractice itemId={item.id} item={item} mode="spaced" onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} onContinue={() => {}} />);

    let input = await screen.findByPlaceholderText('Type the line...');
    fireEvent.change(input, { target: { value: 'First line.' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(screen.getByText(/Chunk 2\/2/)).toBeInTheDocument());
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    input = screen.getByPlaceholderText('Type the line...');
    fireEvent.change(input, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByText('Check'));
    fireEvent.click(screen.getByText('Next'));
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByText('Save Progress'));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const payload = submitMemoryPractice.mock.calls[0][1];
    expect(payload.results).toHaveLength(2);
    expect(payload.results.map(result => result.chunkId)).toEqual(['chunk-a', 'chunk-b']);
  });

  it('shows a Retry — not "No chunks available" — when chunk mastery read fails, and shows empty state after successful retry', async () => {
    getChunkMastery.mockRejectedValueOnce(new Error('Server unavailable'));
    const item = {
      id: 'example-memory',
      title: 'Example Memory',
      content: {
        lines: [{ text: 'First line.' }],
        chunks: [{ id: 'chunk-a', label: 'Chunk A', lineRange: [0, 0] }],
      },
    };

    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode="spaced"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load chunk mastery — Server unavailable');
    });
    expect(screen.queryByText('No chunks available for spaced practice.')).not.toBeInTheDocument();

    getChunkMastery.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByText('No chunks available for spaced practice.')).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('MemoryPractice answer verdict accessibility', () => {
  const item = {
    id: 'example-memory',
    title: 'Example Memory',
    content: {
      lines: [
        { text: 'First example line of text.' },
        { text: 'Second example line of text.' },
        { text: 'Third example line of text.' },
      ],
      chunks: [{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 2] }],
    },
  };
  const renderMode = (mode) => render(
    <MemoryPractice itemId={item.id} item={item} mode={mode} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} onContinue={() => {}} />
  );
  const cases = [
    ['spaced', 'Your answer', 'nothing like it'],
    ['sequence', 'Your answer', 'nothing like it'],
    ['fill-blank', 'Missing words', 'zzz'],
  ];

  it.each(cases)('%s: announces the verdict in a pre-mounted status region, focuses it, and advances on a second Enter', async (mode, label, wrong) => {
    getChunkMastery.mockResolvedValue([{ id: 'example-chunk', label: 'Example Chunk', lineRange: [0, 2], accuracy: 0, hintLevel: 3 }]);
    renderMode(mode);
    const input = await screen.findByLabelText(label);
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('');

    fireEvent.change(input, { target: { value: wrong } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent(/Full line:|Expected:/);
    expect(document.activeElement).toBe(region);
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();

    // A held Enter (auto-repeat) never skips the verdict.
    fireEvent.keyDown(region, { key: 'Enter', repeat: true });
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();

    fireEvent.keyDown(region, { key: 'Enter' });
    const next = await screen.findByLabelText(label);
    expect(document.activeElement).toBe(next);
  });

  it('fill-blank: ignores Shift+Enter and prevents default on plain Enter submission', async () => {
    renderMode('fill-blank');
    const input = await screen.findByLabelText('Missing words');
    fireEvent.change(input, { target: { value: 'zzz' } });

    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(screen.getByLabelText('Missing words')).toBeInTheDocument();

    const plainEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(plainEnter); });
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(screen.queryByLabelText('Missing words')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Full line:/);
  });
});

describe('MemoryPractice deep-link load errors', () => {
  const props = { itemId: 'example-memory', mode: null, onSelectMode: () => {}, onExitMode: () => {}, onBack: () => {} };

  it('renders Item not found only for a genuine 404', async () => {
    getMemoryItem.mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    render(<MemoryPractice {...props} />);
    expect(await screen.findByText('Item not found')).toBeTruthy();
  });

  it('renders a retryable error for a 5xx and recovers on Retry', async () => {
    getMemoryItem.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    getMemoryItem.mockResolvedValueOnce({ id: 'example-memory', title: 'Recovered item', content: { lines: [{ text: 'a' }] } });
    render(<MemoryPractice {...props} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Item not found')).toBeNull();
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(getMemoryItem).toHaveBeenCalledTimes(2);
  });
});

describe('MemoryPractice on a track\'s lyrics', () => {
  const item = {
    id: 'example-memory', title: 'Example Song', trackId: 'track-1',
    content: {
      lines: ['Paper boats', 'Rain on slate', 'Hold the rope', 'Hold the light'].map(text => ({ text })),
      chunks: [{ id: 'chunk-1', label: 'Part 1', lineRange: [0, 1] }, { id: 'chunk-2', label: 'Part 2', lineRange: [2, 3] }],
    },
  };
  const show = (props) => render(
    <MemoryRouter><MemoryPractice itemId={item.id} item={item} mode={null} onSelectMode={() => {}} onExitMode={() => {}} onBack={() => {}} {...props} /></MemoryRouter>
  );

  it('plays the track, except while a recall check is due', async () => {
    getTrack.mockResolvedValue({ id: 'track-1', title: 'Example Song', audioFilename: 'example.mp3' });
    const { unmount } = show();
    expect(await screen.findByLabelText('Play Example Song')).toHaveAttribute('src', '/data/music/example.mp3');
    unmount();
    getTrack.mockClear();
    const due = { ...item, mastery: { chunks: {}, elements: {}, retention: { status: 'mastered', spotCheckAt: '2020-01-01T00:00:00.000Z' } } };
    show({ item: due });
    expect(await screen.findByText(/A recall check is due/)).toBeInTheDocument();
    expect(getTrack).not.toHaveBeenCalled();
  });

  it('counts each answer toward the section its tested target line is in', async () => {
    show({ mode: 'sequence' });
    for (const answer of ['rain on slate', 'hold the rope', 'hold the light']) {
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: answer } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: /^(Next|Finish)$/ }));
    }
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const [, payload] = submitMemoryPractice.mock.calls[0];
    expect(payload.chunkId).toBeNull();
    expect(payload.results.map(({ correct, chunkId }) => [correct, chunkId])).toEqual([[true, 'chunk-1'], [true, 'chunk-2'], [true, 'chunk-2']]);
  });

  it('attaches target line elements only in sequence mode, omits empty elements, and keeps 0-based chunkId without elements in fill-blank', async () => {
    const elementsItem = {
      id: 'elements-song',
      title: 'The Elements Song',
      content: {
        elementMap: {
          H: { name: 'Hydrogen', atomicNumber: 1 },
          He: { name: 'Helium', atomicNumber: 2 },
          Li: { name: 'Lithium', atomicNumber: 3 },
          Be: { name: 'Beryllium', atomicNumber: 4 },
        },
        lines: [
          { text: 'Hydrogen intro', elements: ['H'] },
          { text: 'Helium and Lithium', elements: ['He', 'Li'] },
          { text: 'Plain bridge line', elements: [] },
          { text: 'Beryllium finale', elements: ['Be'] },
        ],
        chunks: [
          { id: 'chunk-1', label: 'Part 1', lineRange: [0, 1] },
          { id: 'chunk-2', label: 'Part 2', lineRange: [2, 3] },
        ],
      },
    };
    const { unmount } = show({ item: elementsItem, mode: 'sequence' });
    for (const answer of ['Helium and Lithium', 'Plain bridge line', 'Beryllium finale']) {
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: answer } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: /^(Next|Finish)$/ }));
    }
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const [, seqPayload] = submitMemoryPractice.mock.calls[0];
    expect(memoryPracticeSchema.safeParse(seqPayload).success).toBe(true);
    expect(seqPayload.mode).toBe('sequence');
    expect(seqPayload.chunkId).toBeNull();
    expect(seqPayload.results).toEqual([
      {
        chunkId: 'chunk-1',
        correct: true,
        word: 'Helium',
        element: null,
        elements: ['He', 'Li'],
        expected: 'Helium and Lithium',
        answered: 'Helium and Lithium',
      },
      {
        chunkId: 'chunk-2',
        correct: true,
        word: 'Plain',
        element: null,
        expected: 'Plain bridge line',
        answered: 'Plain bridge line',
      },
      {
        chunkId: 'chunk-2',
        correct: true,
        word: 'Beryllium',
        element: null,
        elements: ['Be'],
        expected: 'Beryllium finale',
        answered: 'Beryllium finale',
      },
    ]);
    expect(Object.hasOwn(seqPayload.results[1], 'elements')).toBe(false);
    unmount();

    submitMemoryPractice.mockClear();
    show({ item: elementsItem, mode: 'fill-blank' });
    for (let i = 0; i < elementsItem.content.lines.length; i++) {
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      fireEvent.click(screen.getByRole('button', { name: /^(Next|Finish)$/ }));
    }
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const [, fillPayload] = submitMemoryPractice.mock.calls[0];
    expect(memoryPracticeSchema.safeParse(fillPayload).success).toBe(true);
    expect(fillPayload.mode).toBe('fill-blank');
    expect(fillPayload.chunkId).toBeNull();
    expect(fillPayload.results).toEqual([
      { chunkId: 'chunk-1', correct: false, word: expect.any(String), element: null, expected: expect.any(String), answered: '' },
      { chunkId: 'chunk-1', correct: false, word: expect.any(String), element: null, expected: expect.any(String), answered: '' },
      { chunkId: 'chunk-2', correct: false, word: expect.any(String), element: null, expected: expect.any(String), answered: '' },
      { chunkId: 'chunk-2', correct: false, word: expect.any(String), element: null, expected: expect.any(String), answered: '' },
    ]);
    expect(fillPayload.results.every(r => !Object.hasOwn(r, 'elements'))).toBe(true);
  });

  it('normalizes oversized/invalid historical line elements without dropping chunk scores', async () => {
    const knownSymbols = Array.from({ length: 55 }, (_, i) => `El${i + 1}`);
    const elementMap = Object.fromEntries(knownSymbols.map((sym, i) => [sym, { name: `Element ${i + 1}`, atomicNumber: i + 1 }]));
    const historicalElementsItem = {
      id: 'elements-song',
      title: 'Historical Elements Import',
      content: {
        elementMap,
        lines: [
          { text: 'Opening line' },
          {
            text: 'Oversized mixed line',
            elements: ['__proto__', 'constructor', 'prototype', 'toString', 'UnknownTag', '', 'El1', ...knownSymbols],
          },
          {
            text: 'Only invalid tags line',
            elements: ['__proto__', 'constructor', 'legacy-free-text'],
          },
        ],
        chunks: [
          { id: 'chunk-1', label: 'Part 1', lineRange: [0, 1] },
          { id: 'chunk-2', label: 'Part 2', lineRange: [2, 2] },
        ],
      },
    };

    const { unmount } = show({ item: historicalElementsItem, mode: 'sequence' });
    for (const answer of ['Oversized mixed line', 'Only invalid tags line']) {
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: answer } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: /^(Next|Finish)$/ }));
    }
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const [, mixedPayload] = submitMemoryPractice.mock.calls[0];
    expect(mixedPayload.results.map(({ correct, chunkId }) => [correct, chunkId])).toEqual([
      [true, 'chunk-1'],
      [true, 'chunk-2'],
    ]);
    expect(mixedPayload.results[0].elements).toEqual(knownSymbols.slice(0, 50));
    expect(mixedPayload.results[0].elements).toHaveLength(50);
    expect(Object.hasOwn(mixedPayload.results[1], 'elements')).toBe(false);
    expect(memoryPracticeSchema.safeParse(mixedPayload).success).toBe(true);
    unmount();

    submitMemoryPractice.mockClear();
    const unmappedHistoricalItem = {
      id: 'legacy-import',
      title: 'Legacy Poem Without ElementMap',
      content: {
        lines: [
          { text: 'First stanza line' },
          {
            text: 'Second stanza line',
            elements: ['__proto__', 'constructor', ...Array.from({ length: 60 }, (_, i) => `tag-${i}`)],
          },
        ],
        chunks: [
          { id: 'chunk-1', label: 'Stanza 1', lineRange: [0, 1] },
        ],
      },
    };

    show({ item: unmappedHistoricalItem, mode: 'sequence' });
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Second stanza line' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    const [, unmappedPayload] = submitMemoryPractice.mock.calls[0];
    expect(unmappedPayload.results).toHaveLength(1);
    expect(unmappedPayload.results[0]).toMatchObject({ correct: true, chunkId: 'chunk-1' });
    expect(Object.hasOwn(unmappedPayload.results[0], 'elements')).toBe(false);
    expect(memoryPracticeSchema.safeParse(unmappedPayload).success).toBe(true);
  });

  it('fires onPracticeStart once on first answer and saves only answered items on Finish & save in sequence mode', async () => {
    const onPracticeStart = vi.fn();
    const onContinue = vi.fn();
    submitMemoryPractice.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ mastery: {} });
    show({ mode: 'sequence', onPracticeStart, onContinue });

    expect(onPracticeStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'rain on slate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    fireEvent.click(finishBtn);

    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(1);
    expect(submitMemoryPractice.mock.calls[0][1].mode).toBe('sequence');

    // Retryable completion action retries failed save
    fireEvent.click(screen.getByText("Continue Today's Routine"));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  });

  it('flushes partial spaced chunk on Finish & save when not a due spot check', async () => {
    getChunkMastery.mockResolvedValue([
      { id: 'chunk-1', label: 'Part 1', lineRange: [0, 1], accuracy: 50, hintLevel: 0 },
      { id: 'chunk-2', label: 'Part 2', lineRange: [2, 3], accuracy: 50, hintLevel: 0 },
    ]);
    const onPracticeStart = vi.fn();
    show({ mode: 'spaced', onPracticeStart });

    const input = await screen.findByLabelText('Your answer');
    expect(onPracticeStart).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'paper boats' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));
    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice.mock.calls[0][1]).toMatchObject({
      mode: 'sequence',
      chunkId: 'chunk-1',
    });
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(1);
  });

  it('hides Finish & save during a due retention spot check', async () => {
    getChunkMastery.mockResolvedValue([
      { id: 'chunk-1', label: 'Part 1', lineRange: [0, 1], accuracy: 100, hintLevel: 3 },
    ]);
    const dueItem = {
      ...item,
      mastery: { chunks: {}, elements: {}, retention: { status: 'mastered', spotCheckAt: '2020-01-01T00:00:00.000Z' } },
    };
    show({ item: dueItem, mode: 'spaced' });

    const input = await screen.findByLabelText('Your answer');
    fireEvent.change(input, { target: { value: 'paper boats' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
  });

  it('lets Enter reach focused Back and Finish & save buttons on verdicts while advancing from neutral focus', () => {
    const onExitMode = vi.fn();
    show({ mode: 'sequence', onExitMode });

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'rain on slate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));

    const backBtn = screen.getByRole('button', { name: 'Back' });
    backBtn.focus();
    const backKey = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    backBtn.dispatchEvent(backKey);
    expect(backKey.defaultPrevented).toBe(false);
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    finishBtn.focus();
    const finishKey = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    finishBtn.dispatchEvent(finishKey);
    expect(finishKey.defaultPrevented).toBe(false);
    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();

    // Neutral focus on the verdict container still advances on Enter.
    const verdict = screen.getByRole('status');
    verdict.focus();
    fireEvent.keyDown(verdict, { key: 'Enter' });
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
  });
});

describe('ChunkMasteryOverview windowed accuracy', () => {
  it('renders rolling-window percentages from stats.recent and falls back to cumulative stats only when recent is absent', () => {
    const item = {
      id: 'windowed-poem',
      title: 'Windowed Poem',
      content: {
        lines: [{ text: 'Line 1' }, { text: 'Line 2' }, { text: 'Line 3' }, { text: 'Line 4' }],
        chunks: [
          { id: 'c-windowed', label: 'Windowed', lineRange: [0, 0] },
          { id: 'c-fractional', label: 'Fractional', lineRange: [1, 1] },
          { id: 'c-legacy', label: 'Legacy', lineRange: [2, 2] },
          { id: 'c-mastered', label: 'Mastered', lineRange: [3, 3] },
        ],
      },
      mastery: {
        overallPct: 50,
        chunks: {
          // Cumulative is 8/10 (80%), but recent window is 1/4 (25%).
          'c-windowed': { correct: 8, attempts: 10, recent: [0, 0, 0, 1] },
          // Fractional wordCredit entries in recent window: mean = 0.85 -> 85%.
          'c-fractional': { correct: 0, attempts: 4, recent: [0.8, 0.9] },
          // Legacy chunk without recent array falls back to cumulative 3/4 (75%).
          'c-legacy': { correct: 3, attempts: 4 },
          // Mastered chunk stays at 100% regardless of recent/cumulative.
          'c-mastered': { correct: 1, attempts: 2, recent: [0, 1], masteredAt: '2026-12-01T00:00:00.000Z' },
        },
        elements: {},
        retention: { status: 'learning' },
      },
    };

    render(
      <MemoryPractice
        itemId={item.id}
        item={item}
        mode={null}
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Chunk Mastery' }));

    expect(screen.getByRole('meter', { name: 'Windowed mastery' })).toHaveAttribute('aria-valuetext', '25%');
    expect(screen.getByRole('meter', { name: 'Fractional mastery' })).toHaveAttribute('aria-valuetext', '85%');
    expect(screen.getByRole('meter', { name: 'Legacy mastery' })).toHaveAttribute('aria-valuetext', '75%');
    expect(screen.getByRole('meter', { name: 'Mastered mastery' })).toHaveAttribute('aria-valuetext', '100%');
  });
});

describe('MemoryPractice speed-run mode', () => {
  const speedRunItem = {
    id: 'elements-song',
    title: 'The Elements Song',
    content: {
      elementMap: {
        H: { name: 'Hydrogen', atomicNumber: 1 },
        He: { name: 'Helium', atomicNumber: 2 },
        Li: { name: 'Lithium', atomicNumber: 3 },
      },
      lines: [
        { text: 'Hydrogen intro', elements: ['H'] },
        { text: 'Helium and Lithium', elements: ['He', 'Li'] },
        { text: 'Plain bridge line', elements: [] },
      ],
      chunks: [
        { id: 'chunk-1', label: 'Part 1', lineRange: [0, 1] },
        { id: 'chunk-2', label: 'Part 2', lineRange: [2, 2] },
      ],
    },
    mastery: { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } },
  };

  it('runs sequential typed recall with live timer, line progress, no hints, Review mistakes, and mapped speed-run payload', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
      const onPracticeStart = vi.fn();
      render(
        <MemoryPractice
          itemId={speedRunItem.id}
          item={speedRunItem}
          mode="speed-run"
          onSelectMode={() => {}}
          onExitMode={() => {}}
          onBack={() => {}}
          onContinue={() => {}}
          onPracticeStart={onPracticeStart}
        />
      );

      expect(screen.getByText('1 / 3')).toBeInTheDocument();
      expect(screen.getByText('Line 1 of 3')).toBeInTheDocument();
      expect(screen.getByTestId('speed-run-timer')).toHaveTextContent('0:00');
      expect(screen.queryByRole('button', { name: 'Show hint' })).not.toBeInTheDocument();
      expect(screen.queryByText(/Tap to reveal/i)).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByTestId('speed-run-timer')).toHaveTextContent('0:05');

      // Line 1: exact normalized match via Enter
      const input1 = screen.getByLabelText('Your answer');
      fireEvent.change(input1, { target: { value: 'hydrogen intro' } });
      fireEvent.keyDown(input1, { key: 'Enter' });
      expect(onPracticeStart).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('Correct!');
      // Finish & save appears after first answer when not a due spot check
      expect(screen.getByRole('button', { name: 'Finish & save' })).toBeInTheDocument();

      // Second Enter advances from verdict to line 2
      fireEvent.keyDown(screen.getByRole('status'), { key: 'Enter' });
      expect(screen.getByText('2 / 3')).toBeInTheDocument();
      expect(screen.getByText('Hydrogen intro')).toBeInTheDocument();

      // Line 2: wrong answer
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Helium only' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      expect(screen.getByRole('status')).toHaveTextContent('Expected: Helium and Lithium');
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));

      // Line 3: correct answer
      expect(screen.getByText('3 / 3')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Plain bridge line' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      // All lines answered — Finish & save is hidden on final verdict
      expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
      await act(async () => {
        await Promise.resolve();
      });

      // Completion screen shows score, elapsed time, and Review mistakes
      expect(screen.getByText('67%')).toBeInTheDocument();
      expect(screen.getByText('2 of 3 correct')).toBeInTheDocument();
      expect(screen.getByText('5s elapsed')).toBeInTheDocument();
      expect(screen.getByText('Review mistakes')).toBeInTheDocument();
      expect(screen.getByText('Your answer: Helium only')).toBeInTheDocument();
      expect(screen.getByText('Expected: Helium and Lithium')).toBeInTheDocument();

      expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
      const [, payload] = submitMemoryPractice.mock.calls[0];
      expect(memoryPracticeSchema.safeParse(payload).success).toBe(true);
      expect(payload).toMatchObject({
        mode: 'speed-run',
        protocol: 'typed-v1',
        chunkId: null,
        totalMs: 5000,
      });
      expect(payload.results).toEqual([
        {
          lineIndex: 0,
          chunkId: 'chunk-1',
          correct: true,
          word: 'Hydrogen',
          element: null,
          elements: ['H'],
          expected: 'Hydrogen intro',
          answered: 'hydrogen intro',
        },
        {
          lineIndex: 1,
          chunkId: 'chunk-1',
          correct: false,
          word: 'Helium',
          element: null,
          elements: ['He', 'Li'],
          expected: 'Helium and Lithium',
          answered: 'Helium only',
        },
        {
          lineIndex: 2,
          chunkId: 'chunk-2',
          correct: true,
          word: 'Plain',
          element: null,
          expected: 'Plain bridge line',
          answered: 'Plain bridge line',
        },
      ]);
      expect(Object.hasOwn(payload.results[2], 'elements')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('freezes round duration on completion and reuses it across display and failed-save retries', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
      submitMemoryPractice
        .mockRejectedValueOnce(new Error('Network offline'))
        .mockResolvedValueOnce({ mastery: speedRunItem.mastery });
      const onBack = vi.fn();

      const shortItem = {
        ...speedRunItem,
        content: {
          ...speedRunItem.content,
          lines: [
            { text: 'Hydrogen intro', elements: ['H'] },
            { text: 'Plain bridge line', elements: [] },
          ],
          chunks: [{ id: 'chunk-1', label: 'Part 1', lineRange: [0, 1] }],
        },
      };

      render(
        <MemoryPractice
          itemId={shortItem.id}
          item={shortItem}
          mode="speed-run"
          onSelectMode={() => {}}
          onExitMode={() => {}}
          onBack={onBack}
          onContinue={() => {}}
        />
      );

      // Answer line 1 at 2s and line 2 (last answer) at 5s.
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Hydrogen intro' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Plain bridge line' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check' }));

      // Waiting 4s on the final verdict must not drift the frozen timer.
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(screen.getByTestId('speed-run-timer')).toHaveTextContent('0:05');

      fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByRole('alert')).toHaveTextContent('Network offline');
      expect(screen.getByText('5s elapsed')).toBeInTheDocument();
      expect(submitMemoryPractice).toHaveBeenCalledTimes(1);
      expect(submitMemoryPractice.mock.calls[0][1].totalMs).toBe(5000);

      // Retry 12 seconds later: both display and retried payload must keep 5000ms, not 17000ms.
      act(() => {
        vi.advanceTimersByTime(12000);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save Progress' }));
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByText('5s elapsed')).toBeInTheDocument();
      expect(submitMemoryPractice).toHaveBeenCalledTimes(2);
      expect(submitMemoryPractice.mock.calls[1][1].totalMs).toBe(5000);
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disables Finish & save during a due spot check so the full speed-run sequence must be completed', async () => {
    const dueItem = {
      ...speedRunItem,
      mastery: {
        overallPct: 100,
        chunks: {},
        elements: {},
        retention: {
          status: 'mastered',
          spotCheckAt: '2020-01-01T00:00:00.000Z',
          spotCheckCompletedAt: null,
        },
      },
    };

    render(
      <MemoryPractice
        itemId={dueItem.id}
        item={dueItem}
        mode="speed-run"
        onSelectMode={() => {}}
        onExitMode={() => {}}
        onBack={() => {}}
        onContinue={() => {}}
      />
    );

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Hydrogen intro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
    expect(submitMemoryPractice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Helium and Lithium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Plain bridge line' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(submitMemoryPractice).toHaveBeenCalledTimes(1));
    expect(submitMemoryPractice.mock.calls[0][1].mode).toBe('speed-run');
    expect(submitMemoryPractice.mock.calls[0][1].protocol).toBe('typed-v1');
    expect(submitMemoryPractice.mock.calls[0][1].results).toHaveLength(3);
  });
});
