import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinEnrichProgress: vi.fn(),
  getDigitalTwinEnrichQuestion: vi.fn(),
  analyzeWritingSamples: vi.fn(),
  createDigitalTwinDocument: vi.fn(),
  getDigitalTwinDocuments: vi.fn(),
  updateDigitalTwinDocument: vi.fn(),
  submitDigitalTwinEnrichAnswer: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../TwinProviderPicker.jsx', () => ({
  default: ({ providers }) => <div data-testid="picker">{providers.map((p) => p.id).join(',')}</div>,
}));
vi.mock('../ListEnrichment', () => ({ default: () => null }));

import {
  getDigitalTwinEnrichProgress, getDigitalTwinEnrichQuestion, analyzeWritingSamples,
  createDigitalTwinDocument, getDigitalTwinDocuments, updateDigitalTwinDocument, submitDigitalTwinEnrichAnswer
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { getProviders } from '../../../services/apiProviders.js';
import EnrichTab from './EnrichTab';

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
    fireEvent.click(await screen.findByRole('button', { name: /Save to Soul/ }));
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

  it('reports the create error when it fails and no document exists', async () => {
    createDigitalTwinDocument.mockRejectedValue(new Error('disk full'));
    getDigitalTwinDocuments.mockResolvedValue([]);
    const onRefresh = vi.fn();
    await openAndSave(onRefresh);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save writing style: disk full'));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalledWith('Writing style saved');
  });

  it('updates the existing document when the create fails', async () => {
    createDigitalTwinDocument.mockRejectedValue(new Error('exists'));
    getDigitalTwinDocuments.mockResolvedValue([{ id: 'd1', filename: 'WRITING_STYLE.md' }]);
    updateDigitalTwinDocument.mockResolvedValue({});
    await openAndSave();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Writing style saved'));
    expect(updateDigitalTwinDocument).toHaveBeenCalledWith('d1', { content: '# Style' }, { silent: true });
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
