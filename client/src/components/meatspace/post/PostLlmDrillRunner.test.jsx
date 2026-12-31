import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

vi.mock('../../../services/apiMeatspace.js', () => ({
  scorePostLlmDrill: vi.fn(),
}));

import PostLlmDrillRunner, { getPrompts, buildLlmResponseObj, combineTrainingScoreResults } from './PostLlmDrillRunner';
import { scorePostLlmDrill } from '../../../services/apiMeatspace.js';
import { LLM_DRILL_TYPES } from './constants';

const noop = () => {};

function scoredResult(score, feedback, response = {}) {
  return {
    score,
    evaluation: {
      overallScore: score,
      scores: [{ score, feedback }],
      summary: feedback,
      provenance: {
        generator: { schemaVersion: '1', promptVersion: '1', providerId: 'provider-a', model: 'model-a' },
        scorer: { kind: 'llm', rubricVersion: '1', providerId: 'provider-a', model: 'model-a' },
      },
    },
    questions: [{ questionIndex: 0, responseMs: 1000, llmScore: score, llmFeedback: feedback, ...response }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// The four wordplay drill types share their render (WordplayDrillUI.jsx) AND
// scoring core (scoreWordplayResponse) between this in-session runner and the
// standalone WordplayTrainer tab (issue #2097) — these tests confirm both
// hosts render the same UI for all four types, and that the in-session
// training-mode scoring path goes through the shared scorer.
describe('PostLlmDrillRunner — wordplay types render via the shared WordplayDrillUI core', () => {
  it('renders CompoundChainUI for compound-chain', () => {
    render(
      <PostLlmDrillRunner
        drill={{ type: 'compound-chain', challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 1 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );
    expect(screen.getByText('fire')).toBeInTheDocument();
  });

  it('renders BridgeWordUI for bridge-word', () => {
    render(
      <PostLlmDrillRunner
        drill={{ type: 'bridge-word', puzzles: [{ clues: ['news___', '___back'], answer: 'paper' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );
    expect(screen.getByText('news___')).toBeInTheDocument();
    expect(screen.getByText('___back')).toBeInTheDocument();
  });

  it('renders DoubleMeaningUI for double-meaning', () => {
    render(
      <PostLlmDrillRunner
        drill={{ type: 'double-meaning', challenges: [{ word: 'bark', meanings: ['tree covering', 'dog sound'] }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );
    expect(screen.getByText('bark')).toBeInTheDocument();
  });

  it('renders IdiomTwistUI for idiom-twist', () => {
    render(
      <PostLlmDrillRunner
        drill={{ type: 'idiom-twist', challenges: [{ idiom: "Don't put all eggs in one basket", domain: 'programming' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );
    expect(screen.getByText('programming')).toBeInTheDocument();
  });
});

describe('PostLlmDrillRunner — per-question prompt for training-log persistence (issue #2114)', () => {
  // Regression: Bridge Word puzzles carry only `clues`, not rootWord/word/idiom
  // — the prompt fallback chain used to fall through to '' for this mode, so
  // a completed in-session round's persisted training-log breakdown couldn't
  // identify which puzzle a missed answer belonged to.
  it('builds a readable prompt for a completed Bridge Word round from its clue set', async () => {
    const onComplete = vi.fn();
    render(
      <PostLlmDrillRunner
        drill={{ type: 'bridge-word', puzzles: [{ clues: ['news___', '___back'], answer: 'paper' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining={false}
      />
    );

    const input = screen.getByPlaceholderText(/bridge word is/i);
    fireEvent.change(input, { target: { value: 'paper' } });
    fireEvent.click(screen.getByText('Submit'));

    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    const drillResult = onComplete.mock.calls[0][0];
    expect(drillResult.responses[0]).toMatchObject({ prompt: 'news___ / ___back', response: 'paper' });
  });
});

describe('PostLlmDrillRunner — training-mode scoring path', () => {
  it('scores a wordplay type through the shared scoreWordplayResponse core', async () => {
    scorePostLlmDrill.mockResolvedValue(scoredResult(88, 'Great chain!', { items: ['firehouse'] }));

    render(
      <PostLlmDrillRunner
        drill={{ type: 'compound-chain', challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 1 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining
        providerId={null}
        model={null}
      />
    );

    const input = screen.getByPlaceholderText(/other half/i);
    fireEvent.change(input, { target: { value: 'firehouse' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText(/Done — Submit 1 compound\b/));

    await waitFor(() => expect(screen.getByText('88')).toBeInTheDocument());
    expect(scorePostLlmDrill).toHaveBeenCalledWith(
      'compound-chain', expect.any(Object), expect.any(Array), 60000, null, null, { silent: true }
    );
  });

  it('still scores a non-wordplay LLM type (word-association) through its original inline path (unaffected by the wordplay extraction)', async () => {
    scorePostLlmDrill.mockResolvedValue(scoredResult(65, 'Solid associations', { response: 'wave, blue, salt' }));

    render(
      <PostLlmDrillRunner
        drill={{ type: 'word-association', questions: [{ prompt: 'ocean', hints: 'first thing that comes to mind' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining
        providerId={null}
        model={null}
      />
    );

    const input = screen.getByPlaceholderText(/type your associations/i);
    fireEvent.change(input, { target: { value: 'wave, blue, salt' } });
    fireEvent.click(screen.getByText('Next'));

    await waitFor(() => expect(screen.getByText('65')).toBeInTheDocument());
  });

  it('carries the immediate training score into completion without a second request', async () => {
    const onComplete = vi.fn().mockResolvedValue({});
    scorePostLlmDrill.mockResolvedValue(scoredResult(88, 'Great chain!', { items: ['firehouse'] }));

    render(
      <PostLlmDrillRunner
        drill={{ type: 'compound-chain', challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 1 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/other half/i), { target: { value: 'firehouse' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText(/Done — Submit 1 compound\b/));
    await screen.findByText('88');
    fireEvent.click(screen.getByText('Next'));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(scorePostLlmDrill).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({
      score: 88,
      responses: [{ items: ['firehouse'], llmScore: 88 }],
      evaluation: { overallScore: 88, scores: [{ score: 88, feedback: 'Great chain!' }] },
    });
  });

  it('keeps a failed training score retryable without adding a fallback response', async () => {
    scorePostLlmDrill
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce(scoredResult(75, 'Validated', { response: 'wave' }));

    render(
      <PostLlmDrillRunner
        drill={{ type: 'word-association', questions: [{ prompt: 'ocean' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave' } });
    fireEvent.click(screen.getByText('Next'));
    expect(await screen.findByText(/Scoring failed: provider unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Retry scoring'));

    expect(await screen.findByText('75')).toBeInTheDocument();
    expect(scorePostLlmDrill).toHaveBeenCalledTimes(2);
  });

  it('does not let Enter advance past a scoring failure, which would discard the unscored answer', async () => {
    scorePostLlmDrill.mockRejectedValueOnce(new Error('provider unavailable'));
    const onComplete = vi.fn();

    render(
      <PostLlmDrillRunner
        drill={{ type: 'word-association', questions: [{ prompt: 'ocean' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={onComplete}
        isTraining
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave' } });
    fireEvent.click(screen.getByText('Next'));
    expect(await screen.findByText(/Scoring failed: provider unavailable/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Enter' });

    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.getByText('Retry scoring')).toBeInTheDocument();
  });

  it('renders invalidItems and duplicateItems metadata on the training verdict overlay', async () => {
    const scored = scoredResult(60, 'Mixed list', { items: ['firehouse', 'firehouse', 'xyz'] });
    scored.evaluation.scores[0].invalidItems = ['xyz'];
    scored.evaluation.scores[0].duplicateItems = ['firehouse'];
    scored.evaluation.scores[0].validCount = 1;
    scorePostLlmDrill.mockResolvedValue(scored);

    render(
      <PostLlmDrillRunner
        drill={{ type: 'compound-chain', challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 1 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/other half/i), { target: { value: 'firehouse' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText(/Done — Submit 1 compound\b/));

    expect(await screen.findByText('Invalid: xyz')).toBeInTheDocument();
    expect(screen.getByText('Duplicates: firehouse')).toBeInTheDocument();
    expect(screen.queryByText(/Valid items:/)).toBeNull();
  });
});

describe('PostLlmDrillRunner — shared list-builder deduplication and chip removal', () => {
  it('deduplicates case-insensitively and removes chips in VerbalFluencyUI and AlternativeUsesUI', () => {
    const { unmount } = render(
      <PostLlmDrillRunner
        drill={{ type: 'verbal-fluency', categories: [{ category: 'Animals', minExpected: 3 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );

    const input = screen.getByLabelText('Next item');
    fireEvent.change(input, { target: { value: 'Tiger' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.change(input, { target: { value: 'tiger' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.change(input, { target: { value: 'Bear' } });
    fireEvent.click(screen.getByText('Add'));

    expect(screen.getByText('Items (2)')).toBeInTheDocument();
    expect(screen.getByText('Done — Submit 2 items')).toBeInTheDocument();

    fireEvent.click(screen.getAllByText('×')[0]);
    expect(screen.getByText('Items (1)')).toBeInTheDocument();
    expect(screen.queryByText('Tiger')).toBeNull();
    expect(screen.getByText('Bear')).toBeInTheDocument();

    unmount();

    render(
      <PostLlmDrillRunner
        drill={{ type: 'alternative-uses', objects: [{ object: 'Brick', commonUse: 'Building' }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        isTraining={false}
      />
    );

    const useInput = screen.getByLabelText('Next creative use');
    fireEvent.change(useInput, { target: { value: 'Doorstop' } });
    fireEvent.click(screen.getByText('Add'));
    expect(screen.getByText('Uses (1)')).toBeInTheDocument();
    expect(screen.getByText('Done — Submit 1 use')).toBeInTheDocument();
  });
});

describe('combineTrainingScoreResults', () => {
  it('combines already-scored responses without changing their provenance', () => {
    const combined = combineTrainingScoreResults([
      scoredResult(80, 'First'), scoredResult(60, 'Second'),
    ]);

    expect(combined).toMatchObject({
      score: 70,
      evaluation: { overallScore: 70, scores: [{ score: 80 }, { score: 60 }] },
    });
    expect(combined.evaluation.provenance).toEqual(scoredResult(80, 'First').evaluation.provenance);
  });

  it('retains provider provenance when a hybrid response follows a local response', () => {
    const local = scoredResult(100, 'Known answer');
    local.evaluation.provenance.scorer = {
      kind: 'local', rubricVersion: '1', providerId: 'local', model: 'local',
    };
    const hybrid = scoredResult(60, 'Semantically validated');
    hybrid.evaluation.provenance.scorer.kind = 'hybrid';

    const combined = combineTrainingScoreResults([local, hybrid]);

    expect(combined.evaluation.provenance).toEqual(hybrid.evaluation.provenance);
  });
});

// getPrompts pure-function coverage (issue #2102 gap #9): each of the 14
// generatable LLM drill types stores its prompt list under a different key
// (questions/exercises/categories/etc.) — a typo in the switch silently
// leaves that drill type with zero prompts.
const TYPE_FIELD = {
  'word-association': 'questions',
  'story-recall': 'exercises',
  'verbal-fluency': 'categories',
  'wit-comeback': 'scenarios',
  'pun-wordplay': 'challenges',
  'compound-chain': 'challenges',
  'bridge-word': 'puzzles',
  'double-meaning': 'challenges',
  'idiom-twist': 'challenges',
  'what-if': 'scenarios',
  'alternative-uses': 'objects',
  'story-prompt': 'prompts',
  'invention-pitch': 'problems',
  'reframe': 'situations',
};

describe('getPrompts', () => {
  it('returns the correct field array for every one of the 14 LLM drill-type shapes', () => {
    for (const type of LLM_DRILL_TYPES) {
      const field = TYPE_FIELD[type];
      const list = [{ id: 'a' }, { id: 'b' }];
      expect(getPrompts({ type, [field]: list })).toBe(list);
    }
  });

  it('returns an empty array when the type-specific field is missing', () => {
    for (const type of LLM_DRILL_TYPES) {
      expect(getPrompts({ type })).toEqual([]);
    }
  });

  it('returns an empty array for an unrecognized drill type', () => {
    expect(getPrompts({ type: 'not-a-real-type' })).toEqual([]);
  });

  it('returns an empty array when drill is null or undefined', () => {
    expect(getPrompts(null)).toEqual([]);
    expect(getPrompts(undefined)).toEqual([]);
  });
});

// buildLlmResponseObj pure-function coverage (issue #2102 gap #9): every
// response shape stamps `questionIndex` so the server can pair a response
// with its originating prompt by explicit index rather than array position
// (regression fixed in 0a60c8457 — "pair wordplay responses with correct
// challenge by index"). A dropped/misassigned questionIndex silently
// mis-scores responses against the wrong prompt.
describe('buildLlmResponseObj', () => {
  it('stamps sequential questionIndex values matching each prompt position', () => {
    const prompts = [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }];
    const responses = prompts.map((currentPrompt, questionIndex) =>
      buildLlmResponseObj({
        drillType: 'word-association',
        questionIndex,
        items: [],
        inputValue: `answer-${questionIndex}`,
        currentPrompt,
        responseMs: 100,
      })
    );
    expect(responses.map(r => r.questionIndex)).toEqual([0, 1, 2]);
    expect(responses[1]).toMatchObject({ questionIndex: 1, prompt: 'b', response: 'answer-1' });
  });

  it('story-recall: uses the collected items as answers when present', () => {
    const result = buildLlmResponseObj({
      drillType: 'story-recall', questionIndex: 2, items: ['ans1', 'ans2'], inputValue: '', currentPrompt: {}, responseMs: 500,
    });
    expect(result).toEqual({ questionIndex: 2, answers: ['ans1', 'ans2'], responseMs: 500 });
  });

  it('story-recall: falls back to the trimmed inputValue as a single answer when no items were collected', () => {
    const result = buildLlmResponseObj({
      drillType: 'story-recall', questionIndex: 0, items: [], inputValue: '  lone answer  ', currentPrompt: {}, responseMs: 200,
    });
    expect(result).toEqual({ questionIndex: 0, answers: ['lone answer'], responseMs: 200 });
  });

  it.each(['verbal-fluency', 'compound-chain', 'alternative-uses'])('%s: passes the items array through as-is', (drillType) => {
    const items = ['x', 'y', 'z'];
    const result = buildLlmResponseObj({ drillType, questionIndex: 1, items, inputValue: 'ignored', currentPrompt: {}, responseMs: 300 });
    expect(result).toEqual({ questionIndex: 1, items, responseMs: 300 });
  });

  it('other types: builds the prompt from the first available field in the fallback chain and trims the response', () => {
    const result = buildLlmResponseObj({
      drillType: 'wit-comeback',
      questionIndex: 3,
      items: [],
      inputValue: '  witty reply  ',
      currentPrompt: { setup: 'a setup line' },
      responseMs: 400,
    });
    expect(result).toEqual({ questionIndex: 3, prompt: 'a setup line', response: 'witty reply', responseMs: 400 });
  });

  it('other types: falls back to an empty prompt string when currentPrompt has none of the known fields', () => {
    const result = buildLlmResponseObj({
      drillType: 'what-if', questionIndex: 0, items: [], inputValue: 'x', currentPrompt: {}, responseMs: 0,
    });
    expect(result.prompt).toBe('');
  });
});

describe('PostLlmDrillRunner — mid-drill Finish & save', () => {
  const multiPromptDrill = {
    type: 'word-association',
    config: { count: 3 },
    questions: [{ prompt: 'ocean' }, { prompt: 'forest' }, { prompt: 'mountain' }],
  };

  it('hides Finish & save until at least one prompt is answered, then pads remaining prompts unanswered on click', async () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn().mockResolvedValue({ score: 50 });

    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={0}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />
    );

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave, blue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    fireEvent.click(finishBtn);

    await waitFor(() => expect(onFinishEarly).toHaveBeenCalledTimes(1));
    expect(onComplete).not.toHaveBeenCalled();
    expect(onFinishEarly.mock.calls[0][0]).toMatchObject({
      module: 'llm-drills',
      type: 'word-association',
      responses: [
        expect.objectContaining({ questionIndex: 0, prompt: 'ocean', response: 'wave, blue' }),
        { questionIndex: 1, prompt: 'forest', response: '', responseMs: 0 },
        { questionIndex: 2, prompt: 'mountain', response: '', responseMs: 0 },
      ],
    });
  });

  it('never renders Finish & save in benchmark mode', () => {
    const onFinishEarly = vi.fn();
    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        onFinishEarly={onFinishEarly}
        benchmark={{ formId: 'a', protocolVersion: 1 }}
        isTraining={false}
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
  });

  it('retries through onFinishEarly when early-save scoring fails', async () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn()
      .mockRejectedValueOnce(new Error('provider busy'))
      .mockResolvedValueOnce({ score: 40 });

    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={0}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        isTraining={false}
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish & save' }));

    expect(await screen.findByText(/Scoring failed: provider busy/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry scoring' }));

    await waitFor(() => expect(onFinishEarly).toHaveBeenCalledTimes(2));
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('shows Finish & save at prompt 0 when hasCompletedDrills is true and exits directly without LLM scoring', () => {
    const onComplete = vi.fn();
    const onFinishEarly = vi.fn();

    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={1}
        drillCount={2}
        onComplete={onComplete}
        onFinishEarly={onFinishEarly}
        hasCompletedDrills
        isTraining={false}
      />
    );

    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    expect(finishBtn).toBeInTheDocument();
    fireEvent.click(finishBtn);

    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onFinishEarly).toHaveBeenCalledWith();
    expect(onComplete).not.toHaveBeenCalled();
    expect(scorePostLlmDrill).not.toHaveBeenCalled();
    expect(screen.queryByText(/Scoring your completed drill/)).not.toBeInTheDocument();
  });

  it('never renders Finish & save at prompt 0 in benchmark mode even when hasCompletedDrills is true', () => {
    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={1}
        drillCount={2}
        onComplete={noop}
        onFinishEarly={vi.fn()}
        hasCompletedDrills
        benchmark={{ formId: 'a', protocolVersion: 1 }}
        isTraining={false}
      />
    );

    expect(screen.queryByRole('button', { name: 'Finish & save' })).not.toBeInTheDocument();
  });

  it('lets Enter reach a focused Finish & save button during training feedback while advancing from neutral focus', async () => {
    scorePostLlmDrill.mockResolvedValueOnce({
      score: 85,
      questions: [{ questionIndex: 0, prompt: 'ocean', response: 'wave, blue', score: 85 }],
      evaluation: {
        summary: 'Strong associations.',
        scores: [{ score: 85, feedback: 'Nice range of concrete images.' }],
        provenance: {
          scorer: { kind: 'llm', rubricVersion: '1', providerId: 'test', model: 'test-model' },
        },
      },
    });

    render(
      <PostLlmDrillRunner
        drill={multiPromptDrill}
        timeLimitSec={120}
        drillIndex={0}
        drillCount={2}
        onComplete={vi.fn()}
        onFinishEarly={vi.fn()}
        isTraining
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/type your associations/i), { target: { value: 'wave, blue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    const nextBtn = await screen.findByRole('button', { name: /next/i });
    const finishBtn = screen.getByRole('button', { name: 'Finish & save' });
    finishBtn.focus();
    const btnEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    finishBtn.dispatchEvent(btnEvent);
    expect(btnEvent.defaultPrevented).toBe(false);
    expect(nextBtn).toBeInTheDocument();

    // Neutral focus on document.body still advances to the next prompt on Enter.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.getByText('forest')).toBeInTheDocument();
  });
});

describe('PostLlmDrillRunner — deferred onPracticeStart', () => {
  it('fires once on the first added list item and does not double-fire on subsequent items or submit', () => {
    const onPracticeStart = vi.fn();
    render(
      <PostLlmDrillRunner
        drill={{ type: 'verbal-fluency', categories: [{ category: 'Animals', minExpected: 2 }] }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        onPracticeStart={onPracticeStart}
        isTraining={false}
      />
    );
    expect(onPracticeStart).not.toHaveBeenCalled();

    const input = screen.getByLabelText('Next item');
    fireEvent.change(input, { target: { value: 'cat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: 'dog' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: /Done — Submit 2 items/ }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
  });

  it('does not fire during story-recall reading phase and fires once on the first recall answer', () => {
    const onPracticeStart = vi.fn();
    render(
      <PostLlmDrillRunner
        drill={{
          type: 'story-recall',
          exercises: [{
            paragraph: 'A red fox jumped over a fence.',
            questions: [{ question: 'What animal jumped?' }],
          }],
        }}
        timeLimitSec={60}
        drillIndex={0}
        drillCount={1}
        onComplete={noop}
        onPracticeStart={onPracticeStart}
        isTraining={false}
      />
    );
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /I'm Ready/i }));
    expect(onPracticeStart).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'fox' } });
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Submit All Answers' }));
    expect(onPracticeStart).toHaveBeenCalledTimes(1);
  });

  it('does not fire when timer expires with zero responses', () => {
    vi.useFakeTimers();
    try {
      const onComplete = vi.fn();
      const onPracticeStart = vi.fn();
      render(
        <PostLlmDrillRunner
          drill={{ type: 'word-association', questions: [{ prompt: 'ocean' }] }}
          timeLimitSec={1}
          drillIndex={0}
          drillCount={1}
          onComplete={onComplete}
          onPracticeStart={onPracticeStart}
          isTraining={false}
        />
      );
      act(() => { vi.advanceTimersByTime(1200); });
      expect(onPracticeStart).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
