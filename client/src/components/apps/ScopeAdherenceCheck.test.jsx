import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ScopeAdherenceCheck from './ScopeAdherenceCheck';
import { __resetDecisionClassifierAvailability } from './useDecisionClassifierAvailability';
import socket from '../../services/socket';

const isFeatureEnabled = vi.fn();
vi.mock('../../hooks/useInstanceFeatures', () => ({
  useInstanceFeatures: () => ({ isFeatureEnabled }),
}));

const scoreAppScopeAdherence = vi.fn();
vi.mock('../../services/apiApps.js', () => ({
  scoreAppScopeAdherence: (...args) => scoreAppScopeAdherence(...args),
}));

const getDecisionClassifiers = vi.fn();
vi.mock('../../services/apiLocalLlm.js', () => ({
  getDecisionClassifiers: (...args) => getDecisionClassifiers(...args),
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const props = { appId: 'app-001', kind: 'pr', title: 'Expose the dashboard publicly', body: 'Opens the port.' };
/** The overview route's reply for one answer to "can the scope decision's profile be answered?". */
const overview = (available, code = null) => ({
  availability: { enabled: true, profiles: { accurate: { available, measureOnly: false, engine: available ? 'jev' : null, code }, fast: { available: !available } } },
});
const button = () => screen.findByRole('button', { name: /check scope/i });

beforeEach(() => {
  vi.clearAllMocks();
  __resetDecisionClassifierAvailability();
  isFeatureEnabled.mockReturnValue(true);
  getDecisionClassifiers.mockResolvedValue(overview(true));
});

describe('ScopeAdherenceCheck', () => {
  it('renders nothing at all when the decision-classifiers feature is off, and reads no engine status', async () => {
    isFeatureEnabled.mockReturnValue(false);
    const { container } = render(<ScopeAdherenceCheck {...props} />);
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(isFeatureEnabled).toHaveBeenCalledWith('decision-classifiers');
    expect(getDecisionClassifiers).not.toHaveBeenCalled();
  });

  it.each([
    ['no engine that answers it is installed', 'classifiers-not-installed'],
    ['the engine is not ready', 'classifiers-not-ready'],
  ])('renders nothing with the feature on when %s', async (_label, code) => {
    getDecisionClassifiers.mockResolvedValue(overview(false, code));
    const { container } = render(<ScopeAdherenceCheck {...props} />);
    await waitFor(() => expect(getDecisionClassifiers).toHaveBeenCalledWith({ silent: true }));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('stays hidden until the availability is read, and shows once an engine can answer', async () => {
    let answer;
    getDecisionClassifiers.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { container } = render(<ScopeAdherenceCheck {...props} />);
    expect(container).toBeEmptyDOMElement();
    await act(async () => { answer(overview(true)); });
    expect(await button()).toBeInTheDocument();
  });

  it('shares one availability read across every row, and rereads it when an engine reports a status change', async () => {
    getDecisionClassifiers.mockResolvedValue(overview(false, 'classifiers-not-installed'));
    const { container } = render(<><ScopeAdherenceCheck {...props} /><ScopeAdherenceCheck {...props} title="Another change" /><ScopeAdherenceCheck {...props} title="A third change" /></>);
    await waitFor(() => expect(getDecisionClassifiers).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    // The engine finished installing: its own status event is what brings the buttons in, with no reload.
    getDecisionClassifiers.mockResolvedValue(overview(true));
    await act(async () => { socket.emit('jev:status', {}); });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /check scope/i })).toHaveLength(3));
    expect(getDecisionClassifiers).toHaveBeenCalledTimes(2);
    getDecisionClassifiers.mockResolvedValue(overview(false, 'classifiers-not-ready'));
    await act(async () => { socket.emit('laya:status', {}); });
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(getDecisionClassifiers).toHaveBeenCalledTimes(3);
  });

  it('keeps the button when the availability cannot be read, and lets the server name the missing condition', async () => {
    getDecisionClassifiers.mockRejectedValue(new Error('offline'));
    scoreAppScopeAdherence.mockResolvedValue({ ok: false, code: 'classifiers-not-installed' });
    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());
    expect(await screen.findByText(/No decision classifier that answers this is installed/)).toBeInTheDocument();
  });

  it('scores nothing until the operator asks', async () => {
    render(<ScopeAdherenceCheck {...props} />);
    // The scorer is a 9 GB local model. Scoring every visible row on mount is
    // exactly the cold-bootstrap work the AI Provider Usage Policy forbids.
    expect(await button()).toBeInTheDocument();
    expect(scoreAppScopeAdherence).not.toHaveBeenCalled();
  });

  it('names the clause a contradiction was scored against, and says it is advisory', async () => {
    scoreAppScopeAdherence.mockResolvedValue({
      ok: true,
      verdict: 'contradicts',
      clauseId: 'PRD.md#out-of-scope:abc12345',
      clause: { sourceFile: 'PRD.md', headingPath: 'Out of Scope', citation: 'PRD.md § Out of Scope' },
      margin: 0.41,
    });

    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());

    await waitFor(() => expect(screen.getByText('Works against')).toBeInTheDocument());
    // A bare verdict is noise; the citation is what a human can go argue with.
    expect(screen.getByText('PRD.md § Out of Scope')).toBeInTheDocument();
    expect(screen.getByText('advisory only')).toBeInTheDocument();
    expect(scoreAppScopeAdherence).toHaveBeenCalledWith('app-001', {
      kind: 'pr',
      title: 'Expose the dashboard publicly',
      body: 'Opens the port.',
      diffSummary: '',
    });
  });

  it('reads an abstention as no advisory rather than as a verdict', async () => {
    scoreAppScopeAdherence.mockResolvedValue({ ok: true, verdict: 'abstained', clauseId: null, clause: null, margin: 0.04 });

    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());

    await waitFor(() => expect(screen.getByText(/could not separate the options/i)).toBeInTheDocument());
    expect(screen.queryByText(/Works against|Advances|Unrelated/)).not.toBeInTheDocument();
  });

  it('explains an uninstalled scorer instead of leaving the row silent', async () => {
    scoreAppScopeAdherence.mockResolvedValue({ ok: false, code: 'jev-not-installed' });

    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());

    await waitFor(() => expect(screen.getByText(/not installed yet/i)).toBeInTheDocument());
  });

  it.each([
    ['scope-adherence-abuse-blocked', /Abuse Guard flagged/i],
    ['scope-adherence-screening-unavailable', /Abuse Guard could not screen/i],
  ])('shows a useful reason when scope screening returns %s', async (code, label) => {
    scoreAppScopeAdherence.mockResolvedValue({ ok: false, code });

    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());

    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText(/Works against|Advances|Unrelated/)).not.toBeInTheDocument();
  });

  it('swallows a failed request into "no advisory" rather than a toast', async () => {
    scoreAppScopeAdherence.mockRejectedValue(new Error('network'));

    render(<ScopeAdherenceCheck {...props} />);
    await userEvent.click(await button());

    await waitFor(() => expect(screen.getByText(/could not answer for this change/i)).toBeInTheDocument());
  });
});
