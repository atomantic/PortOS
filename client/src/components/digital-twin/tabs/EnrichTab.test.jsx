import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinEnrichProgress: vi.fn(),
  getDigitalTwinEnrichQuestion: vi.fn(),
  analyzeWritingSamples: vi.fn(),
  saveDigitalTwinImport: vi.fn(),
  submitDigitalTwinEnrichAnswer: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../TwinProviderPicker.jsx', () => ({
  default: ({ providers }) => <div data-testid="picker">{providers.map((p) => p.id).join(',')}</div>,
}));
vi.mock('../ListEnrichment', () => ({ default: ({ onBack }) => <button type="button" onClick={onBack}>Back to categories</button> }));

import {
  getDigitalTwinEnrichProgress, getDigitalTwinEnrichQuestion, analyzeWritingSamples,
  saveDigitalTwinImport, submitDigitalTwinEnrichAnswer
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { getProviders } from '../../../services/apiProviders.js';
import EnrichTab from './EnrichTab';
import { pressControl } from '../../../test/pressControl.js';

describe('EnrichTab provider list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  });

  it('shows an error with Retry instead of an empty picker when the provider list fails', async () => {
    getProviders
      .mockRejectedValueOnce(new Error('providers down'))
      .mockResolvedValueOnce({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: /Analyze Your Writing/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load AI providers/i);
    expect(screen.queryByTestId('picker')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('picker')).toHaveTextContent('example'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('EnrichTab progress load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
  });

  it('shows an error with Retry instead of "0/10 categories complete" when the progress read fails', async () => {
    getDigitalTwinEnrichProgress
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ completedCount: 2, totalCategories: 10, categories: {} });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load enrichment progress.*offline/);
    expect(screen.queryByText(/categories complete/)).toBeNull();
    expect(screen.queryByText(/questions answered/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('2/10 categories complete')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('EnrichTab question load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  });

  it('offers Retry instead of "All questions ... answered" when the question read fails', async () => {
    getDigitalTwinEnrichQuestion
      .mockRejectedValueOnce(new Error('provider down'))
      .mockResolvedValueOnce({ questionId: 'q1', question: 'Describe a formative memory.', questionIndex: 0, totalQuestions: 3 });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load the next question.*provider down/);
    expect(screen.queryByText(/All questions for this category have been answered/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    // While the retry is in flight the session stays open; the category grid is not shown.
    expect(screen.queryByRole('button', { name: /Favorite Books/ })).toBeNull();
    expect(await screen.findByText('Describe a formative memory.')).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, undefined, { silent: true });
  });

  it('still reports a finished category when the server has no more questions', async () => {
    getDigitalTwinEnrichQuestion.mockResolvedValue(null);
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    expect(await screen.findByText(/All questions for this category have been answered/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops a question that lands after the user left for another category', async () => {
    let resolveSkip;
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce({ questionId: 'q1', question: 'Describe a formative memory.', questionIndex: 0 })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSkip = resolve; }))
      .mockResolvedValueOnce({ questionId: 'q3', question: 'How do you prefer to communicate?', questionIndex: 0 });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    await screen.findByText('Describe a formative memory.');
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }));
    fireEvent.click(screen.getByRole('button', { name: /Back to categories/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Communication/ }));
    expect(await screen.findByText('How do you prefer to communicate?')).toBeInTheDocument();

    resolveSkip({ questionId: 'q2', question: 'A stale memory question.', questionIndex: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('A stale memory question.')).toBeNull();
    expect(screen.getByText('How do you prefer to communicate?')).toBeInTheDocument();
  });
});


describe('EnrichTab answer submit', () => {
  const first = { questionId: 'q1', question: 'Describe a formative memory.', questionIndex: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
  });

  const openAndSubmit = async () => {
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'A lake.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit Answer/ }));
  };

  it('keeps the form mounted and Skip disabled while progress and the next question load', async () => {
    let resolveProgress;
    let resolveNext;
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
    getDigitalTwinEnrichProgress
      .mockResolvedValueOnce({ categories: {} })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveProgress = resolve; }));
    await openAndSubmit();

    await waitFor(() => expect(resolveProgress).toBeDefined());
    expect(screen.getByText(first.question)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Skip/ })).toBeDisabled();

    resolveProgress({ categories: {} });
    await waitFor(() => expect(resolveNext).toBeDefined());
    expect(screen.getByText(first.question)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Skip/ })).toBeDisabled();

    resolveNext({ questionId: 'q2', question: 'What came next?', questionIndex: 1 });
    expect(await screen.findByText('What came next?')).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('');
    expect(screen.getByLabelText('Your answer')).toHaveAccessibleDescription('What came next?');
    expect(screen.getByRole('button', { name: /Skip/ })).toBeEnabled();
  });

  it('keeps a skipped question skipped after an answer, and asks for it again when the category is reopened', async () => {
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ questionId: 'q2', question: 'What came next?', questionIndex: 1 })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(first);
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    await screen.findByText(first.question);
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }));
    await screen.findByText('What came next?');
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'A lake.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit Answer/ }));

    expect(await screen.findByText(/The ones you skipped come back/)).toBeInTheDocument();
    expect(screen.queryByText(/All questions for this category have been answered/)).toBeNull();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, [0], { silent: true });

    fireEvent.click(screen.getByRole('button', { name: /Back to categories/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    expect(await screen.findByText(first.question)).toBeInTheDocument();
    expect(getDigitalTwinEnrichQuestion).toHaveBeenLastCalledWith('core_memories', undefined, undefined, undefined, { silent: true });
  });

  it('does not load a question for a category the user left during the submit', async () => {
    let resolveSubmit;
    submitDigitalTwinEnrichAnswer.mockImplementationOnce(() => new Promise((resolve) => { resolveSubmit = resolve; }));
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ questionId: 'c1', question: 'How do you prefer to communicate?', questionIndex: 0 });
    await openAndSubmit();

    fireEvent.click(screen.getByRole('button', { name: /Back to categories/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Communication/ }));
    await screen.findByText('How do you prefer to communicate?');

    resolveSubmit({ ok: true });
    await waitFor(() => expect(screen.getByRole('button', { name: /Skip/ })).toBeEnabled());
    expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(2);
    expect(screen.getByText('How do you prefer to communicate?')).toBeInTheDocument();
  });
});

describe('EnrichTab keyboard focus', () => {
  const rating = (n) => ({ questionId: `r${n}`, question: `Statement ${n}.`, questionType: 'scale', scaleQuestionId: `s-${n}`, scaleIndex: n });
  const group = (name) => screen.findByRole('group', { name });
  const button = (name) => screen.findByRole('button', { name });

  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
    const questions = [rating(1), rating(2), rating(3)];
    getDigitalTwinEnrichQuestion.mockImplementation(async () => questions.shift() ?? null);
  });

  it('goes from the category to each next statement, to the end message and back to the card', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    (await button('Personality Assessments')).focus();
    await user.keyboard('{Enter}');
    expect(await group('Statement 1.')).toHaveFocus();

    await user.tab();
    await user.keyboard(' ');
    (await button(/Submit Answer/)).focus();
    await user.keyboard('{Enter}');
    expect(await group('Statement 2.')).toHaveFocus();
    await waitFor(() => expect(screen.getByRole('button', { name: /^1 -/ })).toBeEnabled());
    await user.tab();
    expect(await button(/^1 -/)).toHaveFocus();

    (await button(/Skip/)).focus();
    await user.keyboard('{Enter}');
    expect(await group('Statement 3.')).toHaveFocus();
    (await button(/Skip/)).focus();
    await user.keyboard('{Enter}');
    expect(await group('No more questions')).toHaveFocus();
    (await button(/Back to categories/)).focus();
    await user.keyboard('{Enter}');
    expect(await button('Personality Assessments')).toHaveFocus();
  });

  it('goes into a list category and back to its card', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    (await button('Favorite Books')).focus();
    await user.keyboard('{Enter}');
    expect(await group('Favorite Books')).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(await button('Favorite Books')).toHaveFocus();
  });

  it('leaves focus alone after a mouse click', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    await user.click(await button('Personality Assessments'));
    expect(await group('Statement 1.')).not.toHaveFocus();
    await user.click(await button(/Skip/));
    expect(await group('Statement 2.')).not.toHaveFocus();
  });
});

describe('EnrichTab opened for a gap', () => {
  const rating = { questionId: 'r1', question: 'I worry a lot.', questionType: 'scale', scaleQuestionId: 'n-1', scaleIndex: 8 };
  const open = (query) => render(<MemoryRouter initialEntries={[`/digital-twin/enrich?${query}`]}><EnrichTab /></MemoryRouter>);
  const askedFor = () => getDigitalTwinEnrichQuestion.mock.calls.map(([category, , , , { dimension }]) => [category, dimension]);

  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    submitDigitalTwinEnrichAnswer.mockResolvedValue({ ok: true });
  });

  it('asks about the trait of the gap for the whole session and credits its text answers to it', async () => {
    getDigitalTwinEnrichQuestion
      .mockResolvedValueOnce(rating)
      .mockResolvedValue({ questionId: 't1', question: 'What stresses you?', questionIndex: 0 });
    open('category=personality_assessments&dimension=neuroticism');
    await screen.findByText('I worry a lot.');
    fireEvent.click(screen.getByRole('button', { name: /Skip/ }));
    fireEvent.change(await screen.findByLabelText('Your answer'), { target: { value: 'Noise.' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit Answer/ }));

    await waitFor(() => expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(3));
    expect(submitDigitalTwinEnrichAnswer).toHaveBeenCalledWith(expect.objectContaining({ dimension: 'neuroticism' }));
    expect(askedFor()).toEqual(Array(3).fill(['personality_assessments', 'neuroticism']));

    fireEvent.click(screen.getByRole('button', { name: /Back to categories/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Personality Assessments' }));
    await waitFor(() => expect(askedFor().at(-1)).toEqual(['personality_assessments', undefined]));
  });

  it('ignores a trait it does not know', async () => {
    getDigitalTwinEnrichQuestion.mockResolvedValue(rating);
    open('category=personality_assessments&dimension=constructor');
    await screen.findByText('I worry a lot.');
    expect(askedFor()).toEqual([['personality_assessments', undefined]]);
  });
});

describe('EnrichTab writing style save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    analyzeWritingSamples.mockResolvedValue({ suggestedContent: '# Style', analysis: {} });
  });

  const openAndAnalyze = async (onRefresh) => {
    render(<MemoryRouter><EnrichTab onRefresh={onRefresh} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Analyze Your Writing/i }));
    fireEvent.change(await screen.findByLabelText('Writing sample 1'), { target: { value: 'x'.repeat(60) } });
    await waitFor(() => expect(screen.getByTestId('picker')).toHaveTextContent('example'));
    fireEvent.click(screen.getByRole('button', { name: /Analyze Writing/ }));
  };
  const openAndSave = async (onRefresh) => {
    await openAndAnalyze(onRefresh);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Writing Style' }));
  };

  it('shows no success for a reply that could not be read, and runs again', async () => {
    analyzeWritingSamples.mockResolvedValueOnce({ error: 'The reply could not be read' });
    await openAndAnalyze();
    expect(await screen.findByRole('alert')).toHaveTextContent('The reply could not be read');
    expect(screen.queryByText('Analysis Results')).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('Analysis Results')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gives the keyboard back to Analyze Writing after Run again', async () => {
    analyzeWritingSamples.mockResolvedValue({ error: 'The reply could not be read' });
    await openAndAnalyze();
    await pressControl(userEvent.setup(), await screen.findByRole('button', { name: 'Run again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Analyze Writing/ })).toHaveFocus());
  });

  it('asks before it replaces a writing style document that exists', async () => {
    saveDigitalTwinImport.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'CONFLICT' })).mockResolvedValueOnce({});
    await openAndSave();
    fireEvent.click(await screen.findByRole('button', { name: 'Replace Writing Style' }));
    await waitFor(() => expect(saveDigitalTwinImport).toHaveBeenCalledTimes(2));
    const doc = { filename: 'WRITING_STYLE.md', title: 'Writing Style', category: 'core', content: '# Style' };
    expect(saveDigitalTwinImport.mock.calls.map(([, sent]) => sent)).toEqual([doc, { ...doc, replaces: true }]);
  });
});

describe('EnrichTab category cards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({
      completedCount: 1,
      totalCategories: 10,
      categories: { core_memories: { completed: true, answered: 3, percentage: 100 } }
    });
  });

  it('keeps the heading and progressbar outside the card button and states completion in text', async () => {
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    const button = await screen.findByRole('button', { name: 'Core Memories' });
    const heading = screen.getByRole('heading', { name: 'Core Memories' });
    expect(heading.contains(button)).toBe(true);

    const card = heading.parentElement;
    expect(button.querySelector('h3, [role="progressbar"]')).toBeNull();
    expect(card.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(card.textContent).toContain('Complete');

    const incompleteCard = screen.getByRole('heading', { name: /^Communication/ }).parentElement;
    expect(incompleteCard.textContent).not.toContain('Complete');
  });
});

describe('EnrichTab context chip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  });

  it.each([
    [true, 1],
    [false, 0],
  ])('truncated=%s renders %i chip(s) beside the generated question', async (truncated, count) => {
    getDigitalTwinEnrichQuestion.mockResolvedValue({
      questionId: 'q1', question: 'Describe a formative memory.', isGenerated: true,
      context: { truncated, chars: 7000, limit: 7000, documentsUsed: ['A.md'], documentsOmitted: truncated ? 1 : 0 }
    });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Core Memories/ }));
    expect(await screen.findByText('Describe a formative memory.')).toBeInTheDocument();
    expect(screen.queryAllByTestId('twin-context-chip')).toHaveLength(count);
  });
});

describe('EnrichTab writing analysis results', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  });

  const analyzeWith = async (analysis) => {
    analyzeWritingSamples.mockResolvedValueOnce({ suggestedContent: '# Style', analysis });
    render(<MemoryRouter><EnrichTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Analyze Your Writing/i }));
    fireEvent.change(await screen.findByLabelText('Writing sample 1'), { target: { value: 'x'.repeat(60) } });
    await waitFor(() => expect(screen.getByTestId('picker')).toHaveTextContent('example'));
    fireEvent.click(screen.getByRole('button', { name: /Analyze Writing/ }));
    expect(await screen.findByText('Analysis Results')).toBeInTheDocument();
  };

  it('shows all ten writing analysis fields', async () => {
    await analyzeWith({
      formality: 'casual',
      directness: 7,
      warmth: 6,
      humor: 'dry',
      avgSentenceLength: 14,
      vocabulary: 'Plain, some jargon.',
      structure: 'Leads with the ask.',
      punctuationHabits: 'Frequent em dashes.',
      distinctiveMarkers: ['Short version:', 'worth a look'],
      overallVoice: 'Direct and friendly.',
    });
    expect(screen.getByText('casual')).toBeInTheDocument();
    expect(screen.getByText('7/10')).toBeInTheDocument();
    expect(screen.getByText('6/10')).toBeInTheDocument();
    expect(screen.getByText('dry')).toBeInTheDocument();
    expect(screen.getByText('14 words')).toBeInTheDocument();
    expect(screen.getByText('Plain, some jargon.')).toBeInTheDocument();
    expect(screen.getByText('Leads with the ask.')).toBeInTheDocument();
    expect(screen.getByText('Frequent em dashes.')).toBeInTheDocument();
    expect(screen.getByText('Short version:')).toBeInTheDocument();
    expect(screen.getByText('worth a look')).toBeInTheDocument();
    expect(screen.getByText('Direct and friendly.')).toBeInTheDocument();
  });

  it('keeps the page up when fields have unexpected types, and drops those fields', async () => {
    await analyzeWith({
      formality: { level: 'casual' },
      directness: true,
      warmth: null,
      humor: 'dry',
      avgSentenceLength: 'about fourteen',
      vocabulary: { text: 'plain' },
      structure: '   ',
      punctuationHabits: 42,
      distinctiveMarkers: ['Short version:', { tic: 'x' }, null, 3],
      overallVoice: ['two', 'parts'],
    });
    expect(screen.getByText('dry')).toBeInTheDocument();
    expect(screen.getByText('about fourteen')).toBeInTheDocument();
    expect(screen.queryByText('Formality')).toBeNull();
    expect(screen.queryByText('Directness')).toBeNull();
    expect(screen.queryByText('Warmth')).toBeNull();
    expect(screen.queryByText('Vocabulary')).toBeNull();
    expect(screen.queryByText('Structure')).toBeNull();
    expect(screen.getByText('Punctuation habits')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('Short version:')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('two, parts')).toBeInTheDocument();
  });

  it('accepts a list, a single marker and a score written as text', async () => {
    await analyzeWith({ directness: '7', vocabulary: ['plain', 'some jargon'], distinctiveMarkers: 'Short version:' });
    expect(screen.getByText('7/10')).toBeInTheDocument();
    expect(screen.getByText('plain, some jargon')).toBeInTheDocument();
    expect(screen.getByText('Short version:')).toBeInTheDocument();
  });
});

it('moves keyboard focus from Remove to the writing sample that takes its place', async () => {
  getProviders.mockResolvedValue({ providers: [] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  const user = userEvent.setup();
  render(<MemoryRouter><EnrichTab /></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: /Analyze Your Writing/ }));
  const add = screen.getByRole('button', { name: /Add Another Sample/ });
  await user.click(add);
  await user.click(add);
  await user.type(screen.getByLabelText('Writing sample 3'), 'third');

  await pressControl(user, screen.getByRole('button', { name: 'Remove writing sample 2' }));
  expect(screen.getByLabelText('Writing sample 2')).toHaveFocus();
  expect(screen.getByLabelText('Writing sample 2')).toHaveValue('third');
  await pressControl(user, screen.getByRole('button', { name: 'Remove writing sample 2' }));
  expect(screen.getByLabelText('Writing sample 1')).toHaveFocus();
});

it('says that a follow-up question was skipped, and asks the model for another one only on a click', async () => {
  vi.clearAllMocks();
  getProviders.mockResolvedValue({ providers: [] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  getDigitalTwinEnrichQuestion
    .mockResolvedValueOnce({ questionId: 'g1', question: 'First follow-up?', isGenerated: true })
    .mockResolvedValueOnce({ questionId: 'g2', question: 'Second follow-up?', isGenerated: true });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/?category=values']}><EnrichTab /></MemoryRouter>);

  await screen.findByText('First follow-up?');
  await pressControl(user, screen.getByRole('button', { name: 'Skip' }));
  expect(screen.getByText('You skipped this question.')).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Question skipped' })).toHaveFocus();
  expect(screen.queryByText(/have been answered/)).toBeNull();
  expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole('button', { name: 'Ask another question' }));
  expect(await screen.findByText('Second follow-up?')).toBeInTheDocument();
  expect(getDigitalTwinEnrichQuestion.mock.lastCall[4]).toMatchObject({ skippedQuestions: ['First follow-up?'] });
});

it('asks before Back or Skip drops a typed answer', async () => {
  vi.clearAllMocks();
  getProviders.mockResolvedValue({ providers: [] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  getDigitalTwinEnrichQuestion.mockResolvedValue({ questionId: 'q1', question: 'What do you remember?', questionIndex: 0 });
  const user = userEvent.setup();
  render(<MemoryRouter><EnrichTab /></MemoryRouter>);
  await user.click(await screen.findByRole('button', { name: /Core Memories/ }));
  await user.type(await screen.findByLabelText('Your answer'), 'A lake.');
  for (const name of [/Back to categories/, /Skip/]) {
    await user.click(screen.getByRole('button', { name }));
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Your answer')).toHaveValue('A lake.');
  }
  expect(getDigitalTwinEnrichQuestion).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: /Back to categories/ }));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByRole('button', { name: /Core Memories/ })).toBeInTheDocument();
});

it('asks before a page change drops the suggested documents, and not after they are saved', async () => {
  vi.clearAllMocks();
  getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  getDigitalTwinEnrichQuestion.mockResolvedValue({ questionId: 'q1', question: 'Which memory?', questionType: 'text' });
  analyzeWritingSamples.mockResolvedValue({ suggestedContent: '# Style', analysis: {} });
  saveDigitalTwinImport.mockResolvedValue({});
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/twin']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/twin" element={<EnrichTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: /Analyze Your Writing/i }));
  fireEvent.change(await screen.findByLabelText('Writing sample 1'), { target: { value: 'x'.repeat(60) } });
  await waitFor(() => expect(screen.getByTestId('picker')).toHaveTextContent('example'));
  await user.click(screen.getByRole('button', { name: /Analyze Writing/ }));
  await screen.findByRole('button', { name: 'Save Writing Style' });
  await user.click(screen.getByRole('button', { name: /Analyze Writing/ }));
  expect(analyzeWritingSamples).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Keep it' }));
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep them' }));
  // The document is out of view here, and would be lost all the same.
  await user.click(screen.getByRole('button', { name: 'Core Memories' }));
  await screen.findByText('Which memory?');
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep them' }));
  await user.click(screen.getByRole('button', { name: 'Back to categories' }));
  await user.click(screen.getByRole('button', { name: 'Save Writing Style' }));
  await waitFor(() => expect(screen.queryByText('Preview content')).toBeNull());
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});
