import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinEnrichQuestion: vi.fn(),
  submitDigitalTwinEnrichAnswer: vi.fn(),
}));
vi.mock('../../services/apiDefaultModel.js', () => ({
  getActiveProvider: vi.fn(),
}));
vi.mock('../ui/Toast');

import { getDigitalTwinEnrichQuestion, submitDigitalTwinEnrichAnswer } from '../../services/apiDigitalTwin.js';
import { getActiveProvider } from '../../services/apiDefaultModel.js';
import NextActionBanner from './NextActionBanner';
import toast from '../ui/Toast';

const GAPS = [
  { dimension: 'identity', confidence: 0.2, suggestedCategory: 'core_memories' },
  { dimension: 'values', confidence: 0.3, suggestedCategory: 'values' },
];

const renderBanner = (props = {}) => render(
  <MemoryRouter>
    <NextActionBanner gaps={GAPS} status={{}} traits={{ openness: 0.5 }} {...props} />
  </MemoryRouter>
);

describe('NextActionBanner question load', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('keeps the gap and offers Retry when the question read fails, instead of claiming all questions are answered', async () => {
    getDigitalTwinEnrichQuestion
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce({ questionId: 'q1', question: 'Describe a formative memory.', questionIndex: 0 });
    renderBanner();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load the next question.*provider down/);
    expect(screen.queryByText(/All enrichment questions answered/)).toBeNull();
    expect(screen.getByText(/Quick Enrich: Identity/)).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Describe a formative memory.')).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, undefined, { silent: true, structuredOnly: true, dimension: 'identity' });
  });

  it('still advances to the next gap when the category is exhausted (null answer)', async () => {
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ questionId: 'q2', question: 'What do you value most?', questionIndex: 0 });
    renderBanner();

    expect(await screen.findByText('What do you value most?')).toBeInTheDocument();
    await waitFor(() => expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('values', undefined, undefined, undefined, { silent: true, structuredOnly: true, dimension: 'values' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for one next question per answer even though the parent re-sends gaps after the refresh', async () => {
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ questionId: 'q1', question: 'First question?', questionIndex: 0 })
      .mockResolvedValue({ questionId: 'q2', question: 'Second question?', questionIndex: 1 });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
    let rerenderBanner;
    const onRefresh = vi.fn(() => {
      // The Overview reloads gaps on refresh: same categories, new array.
      rerenderBanner(<MemoryRouter><NextActionBanner gaps={GAPS.map((g) => ({ ...g }))} status={{}} traits={{ openness: 0.5 }} onRefresh={onRefresh} /></MemoryRouter>);
    });
    const view = renderBanner({ onRefresh });
    rerenderBanner = view.rerender;

    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'An answer.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));

    expect(await screen.findByText('Second question?')).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(2);
  });

  it('keeps a skipped question skipped after an answer, also when another gap comes first in between', async () => {
    getDigitalTwinEnrichQuestion.mockImplementation(async (category, _provider, _model, skipped = []) => ({
      questionId: `${category}-${skipped.length}`, question: `${category} question ${skipped.length}`, questionIndex: skipped.length,
    }));
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
    const { rerender } = renderBanner();
    const showGaps = (gaps) => rerender(<MemoryRouter><NextActionBanner gaps={gaps} status={{}} traits={{ openness: 0.5 }} /></MemoryRouter>);

    await screen.findByText('core_memories question 0');
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await screen.findByText('core_memories question 1');
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'An answer.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    await waitFor(() => expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(3));
    expect(getDigitalTwinEnrichQuestion.mock.lastCall.slice(0, 4)).toEqual(['core_memories', undefined, undefined, [0]]);

    showGaps([GAPS[1], GAPS[0]]);
    await screen.findByText('values question 0');
    showGaps(GAPS);
    expect(await screen.findByText('core_memories question 1')).toBeInTheDocument();
  });

  // Uniquely catches the Overview starting a provider call nobody asked for (#14445).
  it('stops at the structured questions on load and generates one only on a click naming the provider', async () => {
    getActiveProvider.mockResolvedValue({ id: 'example', name: 'Example Provider' });
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ category: 'core_memories', exhausted: true })
      .mockResolvedValueOnce({ questionId: 'g1', question: 'A generated follow-up?', isGenerated: true });
    renderBanner();

    const generate = await screen.findByRole('button', { name: 'Generate a follow-up question with Example Provider' });
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, undefined, { silent: true, structuredOnly: true, dimension: 'identity' });

    fireEvent.click(generate);
    expect(await screen.findByText('A generated follow-up?')).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, undefined, { silent: true, structuredOnly: false, dimension: 'identity' });
  });

  it('keeps the skipped questions out of the generated follow-up request', async () => {
    getActiveProvider.mockResolvedValue({ id: 'example', name: 'Example Provider' });
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ questionId: 'q1', question: 'First question?', questionIndex: 0 })
      .mockResolvedValueOnce({ category: 'core_memories', exhausted: true })
      .mockResolvedValueOnce({ questionId: 'g1', question: 'A generated follow-up?', isGenerated: true });
    renderBanner();

    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Generate a follow-up question with Example Provider' }));
    expect(await screen.findByText('A generated follow-up?')).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, [0], { silent: true, structuredOnly: false, dimension: 'identity' });
  });
});

it('offers another follow-up after a skipped one, and does not say that all were answered', async () => {
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue(null);
  getDigitalTwinEnrichQuestion.mockResolvedValueOnce({ questionId: 'g1', question: 'A generated follow-up?', isGenerated: true });
  renderBanner({ gaps: [GAPS[0]] });

  await screen.findByText('A generated follow-up?');
  fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
  expect(screen.getByRole('button', { name: 'Generate a follow-up question' })).toBeInTheDocument();
  expect(screen.queryByText(/All enrichment questions answered/)).toBeNull();
  expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);

  getDigitalTwinEnrichQuestion.mockResolvedValueOnce({ questionId: 'g2', question: 'Another follow-up?', isGenerated: true });
  fireEvent.click(screen.getByRole('button', { name: 'Generate a follow-up question' }));
  await screen.findByText('Another follow-up?');
  expect(getDigitalTwinEnrichQuestion.mock.lastCall[4]).toMatchObject({ skippedQuestions: ['A generated follow-up?'] });
});

describe('NextActionBanner when the gap list changes (#26706)', () => {
  const card = (gaps) => <MemoryRouter><NextActionBanner gaps={gaps} status={{}} traits={{ openness: 0.5 }} /></MemoryRouter>;
  const ask = (category) => ({ questionId: category, question: `${category} question`, questionIndex: 0 });

  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinEnrichQuestion.mockImplementation(async (category) => ask(category));
  });

  it('keeps the question and the typed answer when another gap closes, and loads one for a new first gap', async () => {
    const { rerender } = renderBanner();
    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'Half an ans' } });

    rerender(card([GAPS[0]]));
    expect(screen.getByText('core_memories question')).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('Half an ans');
    expect(screen.queryByText(/All enrichment questions answered/)).toBeNull();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);

    rerender(card([GAPS[1]]));
    expect(await screen.findByText('values question')).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(2);
  });

  it('keeps the question of a later gap when one before it closes', async () => {
    getDigitalTwinEnrichQuestion.mockImplementation(async (category) => (category === 'core_memories' ? null : ask(category)));
    const { rerender } = renderBanner();
    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'Half an ans' } });

    rerender(card([GAPS[1]]));
    expect(screen.getByText('values question')).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('Half an ans');
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(2);
  });
});

describe('NextActionBanner without analyzed traits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinEnrichQuestion.mockResolvedValue({ questionId: 'q1', question: 'Describe a formative memory.', questionIndex: 0 });
  });

  // The shape getDigitalTwinStatus returns: completedCategories is a count.
  const renderWith = (completedCategories) => renderBanner({
    traits: null, gaps: [GAPS[0]], status: { enrichmentProgress: { completedCategories, totalCategories: 14 } },
  });

  it('asks the question of the gap once an enrichment category is complete', async () => {
    renderWith(1);
    expect(await screen.findByText('Describe a formative memory.')).toBeInTheDocument();
    expect(screen.queryByText(/Get started/)).toBeNull();
  });

  it('suggests an assessment while no category is complete', async () => {
    renderWith(0);
    expect(await screen.findByText(/Get started with a personality assessment/)).toBeInTheDocument();
    expect(screen.queryByText('Describe a formative memory.')).toBeNull();
  });
});

describe('NextActionBanner copy prompt', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('says the clipboard is unavailable instead of doing nothing', async () => {
    vi.stubGlobal('navigator', {});
    getDigitalTwinEnrichQuestion.mockResolvedValue(null);
    renderBanner();

    fireEvent.click(await screen.findByRole('button', { name: 'Copy prompt' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Clipboard unavailable'));
  });
});

describe('NextActionBanner named dimension (#26509)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('asks for and credits the gap dimension, reloading when another takes its place in one category', async () => {
    const gap = (dimension) => [{ dimension, confidence: 0.2, suggestedCategory: 'personality_assessments' }];
    getDigitalTwinEnrichQuestion.mockResolvedValue({ questionId: 'q1', question: 'A question?', questionIndex: 0 });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
    const view = renderBanner({ gaps: gap('extraversion') });

    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'An answer.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    await waitFor(() => expect(submitDigitalTwinEnrichAnswer).toHaveBeenCalledWith(expect.objectContaining({ dimension: 'extraversion' })));

    view.rerender(<MemoryRouter><NextActionBanner gaps={gap('neuroticism')} status={{}} traits={{ openness: 0.5 }} /></MemoryRouter>);
    await waitFor(() => expect(getDigitalTwinEnrichQuestion.mock.lastCall[4]).toMatchObject({ dimension: 'neuroticism' }));
  });
});

describe('NextActionBanner submit shortcut', () => {
  it('saves an answer once while the shortcut repeats, keeps it after a failure and works for the next question', async () => {
    vi.clearAllMocks();
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ questionId: 'q1', question: 'First question?', questionIndex: 0 })
      .mockResolvedValueOnce({ questionId: 'q2', question: 'Second question?', questionIndex: 1 })
      .mockResolvedValue({ questionId: 'q3', question: 'Third question?', questionIndex: 2 });
    let settle;
    submitDigitalTwinEnrichAnswer.mockImplementation(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    const user = userEvent.setup();
    renderBanner();
    const submit = '{Control>}{Enter}{Enter}{/Control}';

    const field = await screen.findByLabelText('Your answer');
    await user.type(field, 'An answer.');
    // Both events arrive before React renders the save.
    act(() => {
      for (let i = 0; i < 2; i++) field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    });
    await user.keyboard(submit);
    expect(submitDigitalTwinEnrichAnswer).toHaveBeenCalledTimes(1);
    expect(field).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled();

    await act(async () => settle.reject(new Error('provider down')));
    expect(field).toHaveValue('An answer.');
    await user.keyboard(submit);
    expect(submitDigitalTwinEnrichAnswer).toHaveBeenCalledTimes(2);

    await act(async () => settle.resolve({ ok: true }));
    expect(await screen.findByText('Second question?')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Your answer'), 'Another.');
    await user.keyboard(submit);
    expect(submitDigitalTwinEnrichAnswer).toHaveBeenCalledTimes(3);
    await act(async () => settle.resolve({ ok: true }));
  });
});

describe('NextActionBanner keyboard focus', () => {
  it('goes to the next question after Skip and Submit, and to the button when they run out', async () => {
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({ id: 'example', name: 'Example Provider' });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ questionId: 'q1', question: 'First question?', questionIndex: 0 })
      .mockResolvedValueOnce({ questionId: 'r1', question: 'I like people.', questionType: 'scale', scaleQuestionId: 's-1', scaleIndex: 0 })
      .mockResolvedValueOnce({ questionId: 'q2', question: 'Second question?', questionIndex: 1 })
      .mockResolvedValueOnce({ category: 'core_memories', exhausted: true });
    const user = userEvent.setup();
    const press = async (name) => { (await screen.findByRole('button', { name })).focus(); await user.keyboard('{Enter}'); };
    renderBanner();

    await press('Skip');
    expect(await screen.findByRole('group', { name: 'I like people.' })).toHaveFocus();
    await user.tab();
    await user.keyboard(' ');
    await press('Submit');
    const field = await screen.findByLabelText('Your answer');
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription('Second question?');
    await press('Skip');
    expect(await screen.findByRole('button', { name: /Generate a follow-up question/ })).toHaveFocus();
  });
});

it('asks before Skip, Full enrichment or a link drops a typed answer, and not after a submit', async () => {
  vi.clearAllMocks();
  getDigitalTwinEnrichQuestion.mockImplementation(async (_category, _provider, _model, skipped = []) => ({
    questionId: `q${skipped.length}`, question: `Question ${skipped.length}?`, questionIndex: skipped.length,
  }));
  submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/digital-twin/overview']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/overview" element={<NextActionBanner gaps={GAPS} status={{}} traits={{ openness: 0.5 }} />} />
        <Route path="*" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const answer = () => screen.findByLabelText('Your answer');
  const skip = () => screen.getByRole('button', { name: 'Skip' });
  await user.type(await answer(), 'A lake.');
  for (const control of [skip(), screen.getByRole('button', { name: /Full enrichment/ }), screen.getByRole('link', { name: 'Leave' })]) {
    await user.click(control);
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(await answer()).toHaveValue('A lake.');
  }
  expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);

  await user.click(skip());
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  await screen.findByText('Question 1?');
  await user.type(await answer(), 'A river.');
  await user.click(screen.getByRole('button', { name: /Submit/ }));
  await waitFor(() => expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(3));
  expect(await answer()).toHaveValue('');
  await user.click(screen.getByRole('button', { name: /Full enrichment/ }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

it('lets the user leave after the answer to a generated question was discarded', async () => {
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue(null);
  getDigitalTwinEnrichQuestion.mockResolvedValue({ questionId: 'g1', question: 'A generated follow-up?', isGenerated: true });
  const user = userEvent.setup();
  renderBanner({ gaps: [GAPS[0]] });
  await user.type(await screen.findByLabelText('Your answer'), 'A lake.');
  await user.click(screen.getByRole('button', { name: 'Skip' }));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  await user.click(await screen.findByRole('button', { name: /Generate a follow-up question/ }));
  expect(await screen.findByLabelText('Your answer')).toHaveValue('');
});
