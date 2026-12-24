import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderView, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  getEnrichmentListItems: vi.fn(),
  analyzeEnrichmentList: vi.fn(),
  saveEnrichmentList: vi.fn(),
}));

vi.mock('../ui/Toast');

import { getEnrichmentListItems, analyzeEnrichmentList, saveEnrichmentList } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import ListEnrichment from './ListEnrichment';
import { pressControl } from '../../test/pressControl.js';
import { MemoryRouter } from '../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

const ANALYSIS = {
  itemAnalysis: [{ title: 'Example Book', insights: 'Example insight' }],
  patterns: ['Example pattern'],
  personalityInsights: { exampleTrait: 'Example value' },
  targetDoc: 'example-doc',
  suggestedDocument: 'Example document body',
};

const renderAnalyzed = async (analysis = ANALYSIS) => {
  getEnrichmentListItems.mockResolvedValue([{ title: 'Example Book', note: '' }]);
  analyzeEnrichmentList.mockResolvedValue(analysis);
  render(
    <ListEnrichment
      categoryId="favorite_books"
      onBack={() => {}}
      onRefresh={() => {}}
      providers={[{ id: 'example', name: 'Example', models: ['example-model'] }]}
      selectedProvider={{ providerId: 'example', model: 'example-model' }}
      setSelectedProvider={() => {}}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: /Analyze & Generate/i }));
  await screen.findByRole('button', { name: /Patterns Detected/i });
};

describe('ListEnrichment saved list read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a failed read as a retryable error instead of a blank list a save would replace', async () => {
    getEnrichmentListItems.mockRejectedValueOnce(new Error('boom'));
    getEnrichmentListItems.mockResolvedValue([{ title: 'Example Book', note: '' }]);
    render(
      <ListEnrichment
        categoryId="favorite_books"
        onBack={() => {}}
        onRefresh={() => {}}
        providers={[]}
        selectedProvider={null}
        setSelectedProvider={() => {}}
      />
    );

    expect(await screen.findByText(/Could not load your saved list/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Analyze & Generate/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('Example Book')).toBeInTheDocument();
    expect(getEnrichmentListItems).toHaveBeenCalledWith('favorite_books', { silent: true });
  });
});

describe('ListEnrichment analysis disclosures', () => {
  beforeEach(() => vi.clearAllMocks());

  // Each collapsible header must announce its state (#3922) — the chevron icon
  // alone leaves screen-reader users with no expanded/collapsed feedback.
  it.each([
    ['Item-by-Item Analysis', 'item-analysis-panel', false],
    ['Patterns Detected', 'patterns-panel', true],
    ['Personality Insights', 'insights-panel', true],
  ])('exposes %s as a disclosure wired to its panel', async (label, panelId, defaultOpen) => {
    await renderAnalyzed();
    const button = screen.getByRole('button', { name: new RegExp(label, 'i') });
    expect(button).toHaveAttribute('aria-expanded', String(defaultOpen));
    expect(button).toHaveAttribute('aria-controls', panelId);
    if (defaultOpen) expect(document.getElementById(panelId)).toBeTruthy();
  });

  it('flips aria-expanded when a section is toggled', async () => {
    await renderAnalyzed();
    const button = screen.getByRole('button', { name: /Item-by-Item Analysis/i });
    expect(document.getElementById('item-analysis-panel')).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'true'));
    expect(document.getElementById('item-analysis-panel')).toBeTruthy();

    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
    expect(document.getElementById('item-analysis-panel')).toBeNull();
  });
});

describe('ListEnrichment stored-list load', () => {
  beforeEach(() => vi.clearAllMocks());

  const renderEditor = () => render(
    <ListEnrichment
      categoryId="favorite_books"
      onBack={() => {}}
      onRefresh={() => {}}
      providers={[{ id: 'example', name: 'Example', models: ['example-model'] }]}
      selectedProvider={{ providerId: 'example', model: 'example-model' }}
      setSelectedProvider={() => {}}
    />
  );

  // Saving replaces the stored list, so an editor seeded from a failed read
  // would let the next save overwrite real data with a blank list.
  it('shows an error with Retry instead of a blank editor when the stored list fails to load', async () => {
    getEnrichmentListItems
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ title: 'Example Book', note: '' }]);
    renderEditor();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load .*offline/i);
    expect(screen.queryByRole('button', { name: /Analyze & Generate/i })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByDisplayValue('Example Book')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(saveEnrichmentList).not.toHaveBeenCalled();
  });

  it('opens a blank editor only when the stored list is genuinely empty', async () => {
    getEnrichmentListItems.mockResolvedValue([]);
    renderEditor();
    expect(await screen.findByRole('button', { name: /Analyze & Generate/i })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByRole('textbox').length).toBeGreaterThan(0);
  });

  it('surfaces a failed provider list beside the picker instead of an empty picker', async () => {
    getEnrichmentListItems.mockResolvedValue([]);
    const onRetryProviders = vi.fn();
    render(
      <ListEnrichment
        categoryId="favorite_books"
        onBack={() => {}}
        providers={[]}
        providersError={new Error('providers down')}
        onRetryProviders={onRetryProviders}
        selectedProvider={null}
        setSelectedProvider={() => {}}
      />
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load AI providers/i);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryProviders).toHaveBeenCalledTimes(1);
  });
});

describe('ListEnrichment save', () => {
  beforeEach(() => vi.clearAllMocks());

  it('names the document a save replaces, also after the first save made it', async () => {
    saveEnrichmentList.mockResolvedValue({ targetDoc: 'example-doc' });
    await renderAnalyzed();
    expect(screen.queryByText(/already exists/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save to Digital Twin' }));
    expect(await screen.findByRole('button', { name: 'Replace example-doc' })).toBeInTheDocument();
    expect(screen.getByText(/example-doc already exists. Replace overwrites its whole text./)).toBeInTheDocument();
  });

  it('asks with Replace when the analysis found the document', async () => {
    await renderAnalyzed({ ...ANALYSIS, replaces: true });
    expect(screen.getByRole('button', { name: 'Replace example-doc' })).toBeInTheDocument();
  });
});

describe('ListEnrichment failed analysis', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['an unreadable reply', () => analyzeEnrichmentList.mockResolvedValueOnce({ error: 'The reply could not be read' })],
    ['a failed request', () => analyzeEnrichmentList.mockRejectedValueOnce(new Error('The reply could not be read'))],
  ])('shows %s with Run again, and keeps the list and the previous document', async (_name, arrange) => {
    await renderAnalyzed();
    arrange();
    fireEvent.click(screen.getByRole('button', { name: /Analyze & Generate/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace it' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The reply could not be read Below is the previous analysis.');
    expect(screen.getByDisplayValue('Example Book')).toBeInTheDocument();
    expect(screen.getByText('Example document body')).toBeInTheDocument();

    await pressControl(userEvent.setup(), screen.getByRole('button', { name: 'Run again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Analyze & Generate/i })).toHaveFocus());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(analyzeEnrichmentList).toHaveBeenCalledTimes(3);
  });
});

it('asks before a new analysis replaces the document that is not saved', async () => {
  vi.clearAllMocks();
  await renderAnalyzed();
  const analyze = screen.getByRole('button', { name: /Analyze & Generate/i });
  fireEvent.click(analyze);
  expect(analyzeEnrichmentList).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
  fireEvent.click(analyze);
  fireEvent.click(screen.getByRole('button', { name: 'Replace it' }));
  await waitFor(() => expect(analyzeEnrichmentList).toHaveBeenCalledTimes(2));
});

it('moves keyboard focus to the next Remove, then to the title when one item is left', async () => {
  getEnrichmentListItems.mockResolvedValue(['One', 'Two', 'Three'].map((title) => ({ title, note: '' })));
  const user = userEvent.setup();
  render(<ListEnrichment categoryId="favorite_books" onBack={() => {}} onRefresh={() => {}} providers={[]} selectedProvider={null} setSelectedProvider={() => {}} />);
  await pressControl(user, (await screen.findAllByRole('button', { name: /^Remove/ }))[1]);
  expect(screen.queryByDisplayValue('Two')).toBeNull();
  expect(screen.getAllByRole('button', { name: /^Remove/ })[1]).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByDisplayValue('One')).toHaveFocus();
});

it('saves the list without a model, and asks before Back drops what is not saved', async () => {
  vi.clearAllMocks();
  getEnrichmentListItems.mockResolvedValue([]);
  saveEnrichmentList.mockResolvedValue({ targetDoc: null });
  const onBack = vi.fn();
  const user = userEvent.setup();
  render(<ListEnrichment categoryId="favorite_books" onBack={onBack} onRefresh={() => {}} providers={[]} selectedProvider={null} setSelectedProvider={() => {}} />);
  await user.type(await screen.findByLabelText(/ 1$/), 'Example Book');
  const back = screen.getByRole('button', { name: 'Back to categories' });
  await pressControl(user, back);
  expect(onBack).not.toHaveBeenCalled();
  expect(screen.getByRole('group', { name: 'Discard unsaved changes' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Keep editing' }));
  expect(back).toHaveFocus();
  expect(screen.getByDisplayValue('Example Book')).toBeInTheDocument();

  await pressControl(user, screen.getByRole('button', { name: 'Save list' }));
  expect(saveEnrichmentList).toHaveBeenCalledExactlyOnceWith('favorite_books', undefined, [{ title: 'Example Book', note: '' }], { silent: true });
  expect(analyzeEnrichmentList).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save list' })).toHaveAttribute('aria-disabled', 'true'));
  await user.click(back);
  expect(onBack).toHaveBeenCalledTimes(1);
});

it('does not say "List saved" while notes have no title, and asks before Back drops them', async () => {
  vi.clearAllMocks();
  getEnrichmentListItems.mockResolvedValue([{ title: 'Example Book', note: '' }]);
  saveEnrichmentList.mockResolvedValue({ targetDoc: null });
  const onBack = vi.fn();
  const user = userEvent.setup();
  render(<ListEnrichment categoryId="favorite_books" onBack={onBack} onRefresh={() => {}} providers={[]} selectedProvider={null} setSelectedProvider={() => {}} />);
  await user.type(await screen.findByLabelText(/ 1$/), ' Two');
  await user.click(screen.getByRole('button', { name: /^Add/ }));
  await user.type(screen.getAllByLabelText('Notes (optional)')[1], 'It changed how I plan');
  await user.click(screen.getByRole('button', { name: 'Save list' }));
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/ 2 has notes but no title/));
  expect(saveEnrichmentList).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Back to categories' }));
  expect(onBack).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Keep editing' }));
  await user.type(screen.getByLabelText(/ 2$/, { selector: 'input' }), 'Another Book');
  await user.click(screen.getByRole('button', { name: 'Save list' }));
  expect(saveEnrichmentList.mock.lastCall[2]).toEqual([{ title: 'Example Book Two', note: '' }, { title: 'Another Book', note: 'It changed how I plan' }]);
});
