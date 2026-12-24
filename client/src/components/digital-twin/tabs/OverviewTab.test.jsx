import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinTraits: vi.fn(),
  getDigitalTwinConfidence: vi.fn(),
  getDigitalTwinGaps: vi.fn(),
  getDigitalTwinCompleteness: vi.fn(),
  detectDigitalTwinContradictions: vi.fn(),
  updateDigitalTwinSettings: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../../services/socket';
vi.mock('../SoulWizard', () => ({ default: ({ onComplete, onCancel }) => <><button type="button" onClick={onCancel}>Skip for now</button><button type="button" onClick={onComplete}>Create Soul</button></> }));
vi.mock('../PersonalityMap', () => ({ default: ({ traits }) => <div data-testid="map">{traits ? 'traits' : 'no-traits'}</div> }));
vi.mock('../ConfidenceGauge', () => ({ default: () => <div data-testid="gauge" /> }));
vi.mock('../GapRecommendations', () => ({ default: ({ gaps }) => <div data-testid="gaps">{gaps.length}</div> }));
vi.mock('../NextActionBanner', () => ({ default: () => <div data-testid="banner" /> }));
vi.mock('../TwinProviderPicker.jsx', () => ({
  default: ({ providers }) => <div data-testid="picker">{providers.map((p) => p.id).join(',')}</div>,
}));

import {
  getDigitalTwinTraits,
  getDigitalTwinConfidence,
  getDigitalTwinGaps,
  getDigitalTwinCompleteness,
  detectDigitalTwinContradictions,
  updateDigitalTwinSettings,
} from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';
import OverviewTab from './OverviewTab';
import { pressControl } from '../../../test/pressControl.js';

const STATUS = { documentCount: 2, healthScore: 50, enabledDocuments: 2, documentsByCategory: {} };
const renderTab = () => render(
  <MemoryRouter><OverviewTab status={STATUS} settings={{}} onRefresh={() => {}} onSettingsChange={() => {}} /></MemoryRouter>
);

describe('OverviewTab settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [] });
    updateDigitalTwinSettings.mockResolvedValue({});
  });

  it.each([1000, 4321, 100000])('blocks invalid token counts and saves %i unchanged', async (tokens) => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const input = screen.getByRole('spinbutton', { name: 'Max context tokens' });
    const save = screen.getByRole('button', { name: 'Save Settings' });

    for (const value of ['', '0', '-1', '500', '200000', '1000.5']) {
      fireEvent.change(input, { target: { value } });
      expect(input.value).toBe(value);
      expect(input).toHaveAccessibleDescription('Enter a whole number in the range 1,000–100,000.');
      expect(input).toBeInvalid();
      expect(save).toBeDisabled();
      fireEvent.click(save);
    }
    expect(updateDigitalTwinSettings).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: String(tokens) } });
    expect(input).toBeValid();
    expect(input).not.toHaveAccessibleDescription();
    fireEvent.click(save);
    expect(updateDigitalTwinSettings).toHaveBeenCalledExactlyOnceWith({ maxContextTokens: tokens });
    await waitFor(() => expect(input).not.toBeInTheDocument());
  });

  it('does not send the persona that was active when the panel opened (#26799)', async () => {
    const tab = (settings) => <MemoryRouter><OverviewTab status={STATUS} settings={settings} onRefresh={() => {}} onSettingsChange={() => {}} /></MemoryRouter>;
    const settings = { includePrivacyContext: true, maxContextTokens: 4000, activePersonaId: 'persona-one' };
    const { rerender } = render(tab(settings));
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    rerender(tab({ ...settings, activePersonaId: 'persona-two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    expect(updateDigitalTwinSettings).toHaveBeenCalledExactlyOnceWith({ includePrivacyContext: true, maxContextTokens: 4000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull());
  });
});

describe('OverviewTab failed reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: { openness: 0.5 } });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: { overall: 0.5 } });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [{ dimension: 'x' }] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true }] });
  });

  it('shows an error with Retry when traits/confidence/gaps fail instead of an empty personality map', async () => {
    getDigitalTwinGaps.mockRejectedValueOnce(new Error('gaps offline'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load personality traits, confidence and gaps.*gaps offline/i);
    expect(screen.queryByTestId('gaps')).toBeNull();
    // The banner reads "no gaps" as "Your twin is well-defined".
    expect(screen.queryByTestId('banner')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('gaps')).toHaveTextContent('1');
    expect(screen.getByTestId('banner')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['traits', getDigitalTwinTraits, 'map', 'gauge'],
    ['confidence', getDigitalTwinConfidence, 'gauge', 'map'],
  ])('does not report %s as never measured when it could not be read', async (_, read, card, otherCard) => {
    read.mockRejectedValueOnce(new Error('read offline'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('read offline');
    expect(screen.queryByTestId(card)).toBeNull();
    expect(screen.getByTestId(otherCard)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId(card)).toBeInTheDocument();
  });

  it('shows an error with Retry for a failed provider list instead of an empty picker', async () => {
    getProviders.mockRejectedValueOnce(new Error('providers down')).mockResolvedValueOnce({ providers: [{ id: 'example', enabled: true }] });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load AI providers/i);
    expect(screen.queryByTestId('picker')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('picker')).toHaveTextContent('example'));
  });
});

describe('OverviewTab completeness failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: { overall: 0.5 } });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true }] });
  });

  it('shows a retryable error, not a dead-end message, when the completeness read fails', async () => {
    getDigitalTwinCompleteness
      .mockRejectedValueOnce(new Error('completeness offline'))
      .mockResolvedValueOnce({ score: 100, found: 1, total: 1, missing: [] });
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load completeness analysis.*completeness offline/i);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('100%')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gives a missing section without an Enrich category its next step (#26794)', async () => {
    getDigitalTwinCompleteness.mockResolvedValue({ score: 50, found: 1, total: 2, missing: [
      { id: 'identity', label: 'Identity Basics', description: 'Name', suggestion: 'Create a SOUL.md document', enrichmentCategory: null },
    ] });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /details|missing/i }));
    expect(screen.getByText('Create a SOUL.md document.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Documents' })).toHaveAttribute('href', '/digital-twin/documents');
  });
});

describe('OverviewTab announcements (#22890)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: { overall: 0.5 } });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
  });

  it('announces the completeness analysis while it loads', async () => {
    getDigitalTwinCompleteness.mockReturnValue(new Promise(() => {}));
    renderTab();
    expect(await screen.findByText('Analyzing completeness…')).toHaveAttribute('role', 'status');
  });

  it('renders a failed contradiction check in an alert', async () => {
    detectDigitalTwinContradictions.mockRejectedValue(new Error('provider timed out'));
    renderTab();
    await screen.findByTestId('picker');
    fireEvent.click(screen.getByRole('button', { name: 'Check for Contradictions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('provider timed out');
  });

  it.each([
    [[], 'No contradictions detected'],
    [[{ docs: ['A.md'], explanation: 'x' }], '1 contradiction found'],
  ])('announces the result of a check, and nothing when the next one fails (%j)', async (issues, text) => {
    detectDigitalTwinContradictions.mockResolvedValueOnce({ issues }).mockRejectedValueOnce(new Error('provider timed out'));
    renderTab();
    await screen.findByTestId('picker');
    const button = screen.getByRole('button', { name: 'Check for Contradictions' });
    const announced = () => screen.getAllByRole('status').map((region) => region.textContent).join('');
    fireEvent.click(button);
    await waitFor(() => expect(announced()).toBe(text));
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('provider timed out');
    expect(announced()).toBe('');
  });

  it('shows contradiction severity as visible text, not color alone', async () => {
    detectDigitalTwinContradictions.mockResolvedValue({
      summary: 'Found 4',
      issues: [
        { severity: 'high', docs: ['A.md', 'B.md'], explanation: 'x' },
        { severity: 'medium', docs: ['C.md'], explanation: 'y' },
        { severity: 'low', docs: ['D.md'], explanation: 'z' },
        { severity: 'constructor', docs: ['E.md'], explanation: 'w' },
      ],
    });
    renderTab();
    await screen.findByTestId('picker');
    fireEvent.click(screen.getByRole('button', { name: 'Check for Contradictions' }));
    expect(await screen.findByText('A.md & B.md')).toBeInTheDocument();
    expect(screen.getByText('High')).toHaveTextContent('High severity');
    expect(screen.getByText('Medium')).toBeInTheDocument();
    // An unrecognized (or inherited-key) severity falls back to a labelled Low.
    expect(screen.getAllByText('Low')).toHaveLength(2);
  });
});

describe('OverviewTab contradiction context chip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
  });

  const check = async (result) => {
    detectDigitalTwinContradictions.mockResolvedValue(result);
    renderTab();
    await screen.findByTestId('picker');
    fireEvent.click(screen.getByRole('button', { name: 'Check for Contradictions' }));
  };

  it('shows the chip and how many documents were not compared', async () => {
    await check({
      issues: [],
      message: '2 of 5 documents did not fit the 15,000-character budget and were not compared',
      context: { truncated: true, chars: 15000, limit: 15000, documentsUsed: ['A.md'], documentsOmitted: 2 },
    });
    expect(await screen.findByTestId('twin-context-chip')).toBeInTheDocument();
    expect(screen.getByText(/2 of 5 documents did not fit/)).toBeInTheDocument();
  });

  it('shows only the reason when there was nothing to compare', async () => {
    await check({ message: 'Need at least 2 documents to detect contradictions' });
    expect(await screen.findByText('Need at least 2 documents to detect contradictions', { ignore: '.sr-only' })).toBeInTheDocument();
    expect(screen.queryByText('No contradictions detected')).toBeNull();
  });

  it('shows no success for a reply that could not be read, and runs again', async () => {
    await check({ error: 'The reply could not be read' });
    expect(await screen.findByRole('alert')).toHaveTextContent('The reply could not be read');
    expect(screen.queryByText('No contradictions detected')).toBeNull();

    detectDigitalTwinContradictions.mockResolvedValue({ issues: [], summary: 'The documents are consistent.' });
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('No contradictions detected', { ignore: '.sr-only' })).toBeInTheDocument();
    expect(screen.getByText('The documents are consistent.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gives the keyboard back to the check after Run again', async () => {
    await check({ error: 'The reply could not be read' });
    detectDigitalTwinContradictions.mockResolvedValue({ issues: [] });
    await pressControl(userEvent.setup(), await screen.findByRole('button', { name: 'Run again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check for Contradictions' })).toHaveFocus());
  });

  it('shows no chip when every document was compared', async () => {
    await check({
      issues: [],
      context: { truncated: false, chars: 900, limit: 15000, documentsUsed: ['A.md', 'B.md'], documentsOmitted: 0 },
    });
    expect(await screen.findByText('No contradictions detected', { ignore: '.sr-only' })).toBeInTheDocument();
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });
});

it('View Details links the run it stands beside (#26791)', async () => {
  const user = userEvent.setup();
  const lastTestRun = { runId: 'run-1', score: 0.2, passed: 3, total: 15, model: 'm1', timestamp: new Date().toISOString() };
  function Location() { const { pathname, search } = useLocation(); return <p>{pathname + search}</p>; }
  render(
    <MemoryRouter><OverviewTab status={{ ...STATUS, lastTestRun }} settings={{}} onRefresh={() => {}} onSettingsChange={() => {}} /><Location /></MemoryRouter>
  );
  await user.click(await screen.findByRole('button', { name: 'View Details' }));
  expect(screen.getByText('/digital-twin/test?run=run-1')).toBeInTheDocument();
});

describe('OverviewTab CoS integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [] });
  });

  it('names the per-task opt-in and offers no global CoS injection switch', async () => {
    renderTab();
    expect(await screen.findByText('Include Digital Twin')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByLabelText(/inject soul context/i)).toBeNull();
    expect(screen.getByLabelText(/Inject Privacy Vault identity facts/).closest('label')).toHaveTextContent('to Chief of Staff tasks with Include Digital Twin on.');
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull();
  });
});

describe('OverviewTab document category tiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [] });
  });

  it('renders each tile as a native link to the documents page', async () => {
    render(
      <MemoryRouter>
        <OverviewTab status={{ ...STATUS, documentsByCategory: { core: 1, audio: 3, creative: 0 } }} settings={{}} onRefresh={() => {}} onSettingsChange={() => {}} />
      </MemoryRouter>
    );
    const core = await screen.findByRole('link', { name: 'Core Identity: 1 document' });
    expect(core.tagName).toBe('A');
    expect(core.getAttribute('href')).toBe('/digital-twin/documents');
    expect(screen.getByRole('link', { name: /: 3 documents$/ }).getAttribute('href')).toBe('/digital-twin/documents');
    // Exactly the categories the server counted: one it left out must not read as "0 documents".
    expect(screen.getByRole('link', { name: 'Creative: 0 documents' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Lifestyle/ })).toBeNull();
  });
});

describe('OverviewTab change events and failed re-runs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    getProviders.mockResolvedValue({ providers: [{ id: 'example', enabled: true, defaultModel: 'm' }] });
  });

  it('re-reads gaps and completeness when digital-twin:changed arrives', async () => {
    renderTab();
    await waitFor(() => expect(getDigitalTwinGaps).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('gaps')).toBeNull();

    getDigitalTwinGaps.mockResolvedValue({ gaps: [{ id: 'g1' }, { id: 'g2' }] });
    await act(async () => { socket.emit('digital-twin:changed', {}); });

    await waitFor(() => expect(screen.getByTestId('gaps')).toHaveTextContent('2'));
    expect(getDigitalTwinCompleteness).toHaveBeenCalledTimes(2);
  });

  it('keeps the earlier contradiction findings and shows the error when a re-run fails', async () => {
    detectDigitalTwinContradictions.mockResolvedValueOnce({ summary: 'Found 1', issues: [{ severity: 'high', docs: ['A', 'B'], description: 'd' }] });
    renderTab();
    await screen.findByTestId('picker');
    fireEvent.click(screen.getByRole('button', { name: 'Check for Contradictions' }));
    expect(await screen.findByText('Found 1')).toBeInTheDocument();

    detectDigitalTwinContradictions.mockRejectedValueOnce(new Error('provider timed out'));
    fireEvent.click(screen.getByRole('button', { name: 'Check for Contradictions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('provider timed out');
    expect(screen.getByText('Found 1')).toBeInTheDocument();
  });
});

describe('OverviewTab first run', () => {
  it('offers to create the twin when only the behavioral tests exist', async () => {
    getProviders.mockResolvedValue({ providers: [] });
    getDigitalTwinTraits.mockResolvedValue({ traits: {} });
    getDigitalTwinConfidence.mockResolvedValue({ confidence: {} });
    getDigitalTwinGaps.mockResolvedValue({ gaps: [] });
    getDigitalTwinCompleteness.mockResolvedValue(null);
    render(
      <MemoryRouter>
        <OverviewTab status={{ documentCount: 1, documentsByCategory: { behavioral: 1 } }} settings={{}} onRefresh={() => {}} onSettingsChange={() => {}} />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { name: 'Create Your Digital Twin' })).toBeInTheDocument();
  });
});

it('returns keyboard focus to the Settings button after Save', async () => {
  updateDigitalTwinSettings.mockResolvedValue({});
  const user = userEvent.setup();
  renderTab();
  await pressControl(user, await screen.findByRole('button', { name: 'Settings' }));
  await pressControl(user, screen.getByRole('button', { name: 'Save Settings' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus();
});

it('moves keyboard focus to the wizard, back to Start Wizard, and to the overview of the new twin', async () => {
  const Page = () => {
    const [status, setStatus] = useState({ documentCount: 0 });
    return <MemoryRouter><OverviewTab status={status} settings={{}} onRefresh={() => setTimeout(() => setStatus(STATUS))} onSettingsChange={() => {}} /></MemoryRouter>;
  };
  const user = userEvent.setup();
  render(<Page />);
  await pressControl(user, screen.getByRole('button', { name: 'Start Wizard' }));
  expect(screen.getByRole('group', { name: 'Soul wizard' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Skip for now' }));
  expect(screen.getByRole('button', { name: 'Start Wizard' })).toHaveFocus();
  await user.keyboard('{Enter}');
  await pressControl(user, screen.getByRole('button', { name: 'Create Soul' }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Overview' })).toHaveFocus());
});
