import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinGaps: vi.fn(),
  getDigitalTwinEnrichProgress: vi.fn(),
  analyzeAssessment: vi.fn(),
  saveDigitalTwinImport: vi.fn(),
}));
const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../../ui/Toast');

import { analyzeAssessment, getDigitalTwinEnrichProgress, getDigitalTwinGaps, saveDigitalTwinImport } from '../../../services/apiDigitalTwin.js';
import InterviewTab from './InterviewTab';
import { pressControl } from '../../../test/pressControl.js';

const renderTab = () => render(<MemoryRouter><InterviewTab /></MemoryRouter>);

describe('InterviewTab gaps load', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  });

  it('shows an error with Retry, not the no-weak-areas copy, when the gaps read fails', async () => {
    getDigitalTwinGaps
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ gaps: [{ dimension: 'openness', confidence: 0.2, suggestedCategory: null }] });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load enrichment gaps.*offline/i);
    expect(screen.queryByText(/No gap data available/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('openness')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says there are no weak areas, and does not ask for a calculation, when the gap list is genuinely empty', async () => {
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    renderTab();
    expect(await screen.findByText(/No weak areas\. Your digital twin has strong confidence/)).toBeInTheDocument();
    expect(screen.queryByText(/run confidence calculation/i)).toBeNull();
    expect(screen.queryByText(/No gap data available/i)).toBeNull();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('InterviewTab enrichment progress load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
  });

  it('shows an error with Retry instead of every category at 0% when the progress read fails', async () => {
    getDigitalTwinEnrichProgress
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ categories: { core_memories: { percentage: 40 } } });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load enrichment progress.*offline/);
    expect(screen.queryByText('0%')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('40%')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('InterviewTab default model routing', () => {
  const ASSESSMENT = 'A'.repeat(60);

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    analyzeAssessment.mockResolvedValue({ analysisResult: { summary: 'Done' }, gaps: [] });
  });

  it('shows the chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const { unmount } = renderTab();
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: ASSESSMENT } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await waitFor(() => expect(analyzeAssessment).toHaveBeenCalledWith({ content: ASSESSMENT, providerId: 'llm', model: 'model-a', effort: 'high' }, { silent: true }));
    unmount();

    analyzeAssessment.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    renderTab();
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: ASSESSMENT } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await waitFor(() => expect(analyzeAssessment).toHaveBeenCalledWith({ content: ASSESSMENT }, { silent: true }));
  });

  it('shows the shortened-context chip only when the server reports truncation', async () => {
    analyzeAssessment.mockResolvedValue({ analysisResult: { summary: 'Done', context: { truncated: true, chars: 31_990, limit: 32_000 } }, gaps: [] });
    const { unmount } = renderTab();
    fireEvent.change(await screen.findByLabelText('Personality assessment'), { target: { value: ASSESSMENT } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    expect(await screen.findByTestId('twin-context-chip')).toHaveTextContent('shortened');
    unmount();

    analyzeAssessment.mockResolvedValue({ analysisResult: { summary: 'Done', context: { truncated: false, chars: 500, limit: 32_000 } }, gaps: [] });
    renderTab();
    fireEvent.change(await screen.findByLabelText('Personality assessment'), { target: { value: ASSESSMENT } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await screen.findByText('Done');
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });

  it('shows the limit in the counter and disables Analyze over it', async () => {
    renderTab();
    const box = await screen.findByLabelText('Personality assessment');
    fireEvent.change(box, { target: { value: 'x'.repeat(32_000) } });
    expect(screen.getByText(/32,000 \/ 32,000 characters/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();

    fireEvent.change(box, { target: { value: 'x'.repeat(32_001) } });
    expect(screen.getByText(/32,001 \/ 32,000 characters.*over the limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeDisabled();
  });
});

describe('InterviewTab suggested replacements', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
    saveDigitalTwinImport.mockResolvedValue({ document: {} });
  });

  it('previews an existing document and replaces it only after a click on Replace', async () => {
    const doc = { filename: 'VALUES.md', title: 'Values', category: 'core', content: '# Revised values', replaces: true };
    analyzeAssessment.mockResolvedValue({ analysisResult: { summary: 'Done', suggestedDocuments: [doc] }, gaps: [] });
    renderTab();
    fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: 'Example assessment. '.repeat(5) } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));

    expect(await screen.findByText('# Revised values')).toBeInTheDocument();
    expect(saveDigitalTwinImport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Replace/ }));
    await waitFor(() => expect(screen.queryByText('# Revised values')).toBeNull());
    expect(saveDigitalTwinImport).toHaveBeenCalledWith('interview', doc, { silent: true });
  });

  it('asks with Replace when a Save finds the document already there', async () => {
    const doc = { filename: 'NEW.md', title: 'New', content: '# New' };
    analyzeAssessment.mockResolvedValue({ analysisResult: { suggestedDocuments: [doc] }, gaps: [] });
    saveDigitalTwinImport.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'CONFLICT' }));
    renderTab();
    fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: 'Example assessment. '.repeat(5) } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));

    fireEvent.click(await screen.findByRole('button', { name: /^Save/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Replace/ }));
    await waitFor(() => expect(screen.queryByText('# New')).toBeNull());
    expect(saveDigitalTwinImport).toHaveBeenLastCalledWith('interview', { ...doc, replaces: true }, { silent: true });
  });
});

it('moves keyboard focus to the suggested documents after a save, and to the results after the last one', async () => {
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  saveDigitalTwinImport.mockResolvedValue({ document: {} });
  const doc = (title) => ({ filename: `${title}.md`, title, content: `# ${title}` });
  analyzeAssessment.mockResolvedValue({ analysisResult: { suggestedDocuments: [doc('First'), doc('Second')] }, gaps: [] });
  const user = userEvent.setup();
  renderTab();
  fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: 'Example assessment. '.repeat(5) } });
  fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
  await pressControl(user, (await screen.findAllByRole('button', { name: /^Save/ }))[0]);
  await waitFor(() => expect(screen.queryByText('# First')).toBeNull());
  expect(screen.getByRole('group', { name: 'Suggested documents' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: /^Save/ }));
  await waitFor(() => expect(screen.queryByText('# Second')).toBeNull());
  expect(screen.getByRole('group', { name: 'Analysis results' })).toHaveFocus();
});

it('asks before a page change drops the suggested documents, and not after they are saved', async () => {
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
  getDigitalTwinEnrichProgress.mockResolvedValue({ categories: {} });
  analyzeAssessment.mockResolvedValue({ analysisResult: { suggestedDocuments: [{ filename: 'VALUES.md', title: 'Values', content: '# Values', replaces: true }] }, gaps: [] });
  saveDigitalTwinImport.mockResolvedValue({});
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/twin']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/twin" element={<InterviewTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.change(screen.getByLabelText('Personality assessment'), { target: { value: 'x'.repeat(60) } });
  await user.click(screen.getByRole('button', { name: 'Analyze' }));
  await screen.findByRole('button', { name: 'Replace Values' });
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep them' }));
  await user.click(screen.getByRole('button', { name: 'Replace Values' }));
  await waitFor(() => expect(screen.queryByText('Preview content')).toBeNull());
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});
