import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../../test/pressControl.js';
import useBusyControlFocus from '../../../hooks/useBusyControlFocus.js';

vi.mock('../../ui/Toast');
vi.mock('../../../services/apiDigitalTwin.js', () => ({ getDigitalTwinRunDetails: vi.fn() }));

import { MemoryRouter } from '../../../lib/router/index.js';
import { getDigitalTwinRunDetails } from '../../../services/apiDigitalTwin.js';

import TwinEvaluationSuitePanel, { SuiteModelResponses } from './TwinEvaluationSuitePanel';

// #2385 — a suite load FAILURE (server/network) must render a distinct
// load-error state with Retry, never collapse into the genuinely-empty
// "No suite" copy. These tests cover both the failure and empty responses.

const render = (ui) => renderBare(ui, { wrapper: MemoryRouter });
const StubIcon = (props) => <svg data-testid="stub-icon" {...props} />;

const makeSuite = (overrides = {}) => ({
  HeaderIcon: StubIcon,
  title: 'Values-Alignment Tests',
  description: 'desc',
  runLabel: 'Run Dilemmas',
  loadingText: 'Loading values suite',
  itemLabel: 'Dilemma',
  emptyState: <span>No values-alignment suite found.</span>,
  scoreLabel: 'Alignment Score',
  countField: 'aligned',
  historyTitle: 'Recent Values Runs',
  statusMap: {},
  passResult: 'aligned',
  failResult: 'misaligned',
  getTests: vi.fn().mockResolvedValue([]),
  getHistory: vi.fn().mockResolvedValue([]),
  runTests: vi.fn(),
  successToast: 'done',
  ...overrides,
});

const renderPanel = (suite) =>
  render(
    <TwinEvaluationSuitePanel
      suite={suite}
      renderDetail={() => null}
      selectedProviders={[{ providerId: 'p1', model: 'm1' }]}
    />
  );

describe('TwinEvaluationSuitePanel load states', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders a distinct load-error state with Retry when the suite load fails', async () => {
    const getTests = vi.fn().mockRejectedValue(new Error('boom'));
    renderPanel(makeSuite({ getTests }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Values-Alignment Tests — boom');
    // The empty-suite copy must NOT appear — failure and empty are distinct.
    expect(screen.queryByText(/no values-alignment suite found/i)).not.toBeInTheDocument();

    const retry = screen.getByRole('button', { name: /retry/i });
    getTests.mockResolvedValueOnce([]);
    await userEvent.click(retry);

    await waitFor(() =>
      expect(screen.queryByText(/could not load/i)).not.toBeInTheDocument()
    );
    // Recovered into the (genuinely) empty state, not the error state.
    expect(screen.getByText(/no values-alignment suite found/i)).toBeInTheDocument();
    expect(getTests).toHaveBeenCalledTimes(2);
  });

  it('renders the empty-suite copy (not the error state) for a successful empty response', async () => {
    renderPanel(makeSuite({ getTests: vi.fn().mockResolvedValue([]) }));

    await waitFor(() =>
      expect(screen.getByText(/no values-alignment suite found/i)).toBeInTheDocument()
    );
    expect(screen.queryByText(/could not load/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });
});

describe('TwinEvaluationSuitePanel keyboard focus', () => {
  // `App` mounts `useBusyControlFocus` for every page.
  const Page = ({ children }) => {
    useBusyControlFocus();
    return <main><section data-testid="tab">{children}</section></main>;
  };

  it('keeps the place on the page after Retry, when the read fails again and when it works', async () => {
    const getTests = vi.fn().mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    render(<Page><TwinEvaluationSuitePanel suite={makeSuite({ getTests })} renderDetail={() => null} /></Page>);

    await pressControl(user, await screen.findByRole('button', { name: 'Retry' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(getTests).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('tab')).toContainElement(document.activeElement);

    getTests.mockResolvedValue([]);
    await pressControl(user, retry);
    expect(await screen.findByText(/no values-alignment suite found/i)).toBeInTheDocument();
    expect(screen.getByTestId('tab')).toContainElement(document.activeElement);
  });
});

describe('TwinEvaluationSuitePanel results table', () => {
  it('exposes a named table with column and row headers', async () => {
    const suite = makeSuite({
      getTests: vi.fn().mockResolvedValue([{ testId: 1, testName: 'Trolley' }]),
      runTests: vi.fn().mockResolvedValue({
        results: [{ providerId: 'p1', model: 'm1', score: 1, aligned: 1, total: 1, results: [] }],
      }),
    });
    renderPanel(suite);

    await userEvent.click(await screen.findByRole('button', { name: /run dilemmas/i }));

    expect(await screen.findByRole('table', { name: 'Values-Alignment Tests results by model' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'm1' })).toHaveAttribute('scope', 'col');
    expect(screen.getByRole('rowheader', { name: /trolley/i })).toHaveAttribute('scope', 'row');
    expect(screen.getByRole('rowheader', { name: 'Alignment Score' })).toHaveAttribute('scope', 'row');
  });
});

describe('TwinEvaluationSuitePanel row disclosure (#22889)', () => {
  it('renders the expanded detail as the row right after the clicked row', async () => {
    const suite = makeSuite({
      getTests: vi.fn().mockResolvedValue([{ testId: 1, testName: 'Trolley' }, { testId: 2, testName: 'Lifeboat' }]),
      runTests: vi.fn().mockResolvedValue({
        results: [{ providerId: 'p1', model: 'm1', score: 1, aligned: 2, total: 2, results: [] }],
      }),
    });
    render(
      <TwinEvaluationSuitePanel
        suite={suite}
        renderDetail={(item) => <p>detail for {item.testName}</p>}
        selectedProviders={[{ providerId: 'p1', model: 'm1' }]}
      />
    );
    await userEvent.click(await screen.findByRole('button', { name: /run dilemmas/i }));

    const toggle = await screen.findByRole('button', { name: /trolley/i });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = document.getElementById(toggle.getAttribute('aria-controls'));
    expect(detail).toHaveTextContent('detail for Trolley');
    expect(toggle.closest('tr').nextElementSibling).toBe(detail);
    expect(detail.nextElementSibling).toBe(screen.getByRole('button', { name: /lifeboat/i }).closest('tr'));
  });
});

describe('SuiteModelResponses status text (#22890)', () => {
  it('renders the visible result label beside a decorative icon in the expanded heading', async () => {
    const statusMap = { misaligned: { label: 'Misaligned', color: 'bg-x text-red-400' } };
    const runTests = vi.fn().mockResolvedValue(
      { score: 0, aligned: 0, total: 1, results: [{ testId: 1, result: 'misaligned', response: 'r' }] }
    );
    render(
      <TwinEvaluationSuitePanel
        suite={makeSuite({ statusMap, runTests, getTests: vi.fn().mockResolvedValue([{ testId: 1, testName: 'Dilemma one' }]) })}
        renderDetail={(item, ctx) => <SuiteModelResponses item={item} label="Response" {...ctx} />}
        selectedProviders={[{ providerId: 'p1', model: 'm1' }]}
      />
    );
    await userEvent.click(await screen.findByRole('button', { name: /run dilemmas/i }));
    await userEvent.click(await screen.findByRole('button', { name: /1\. Dilemma one/ }));

    const heading = await screen.findByRole('heading', { name: /m1 Response/ });
    expect(heading).toHaveTextContent('m1 Response Misaligned');
    expect(heading.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('TwinEvaluationSuitePanel tests that were not scored', () => {
  const run = async (result) => {
    renderPanel(makeSuite({
      getTests: vi.fn().mockResolvedValue([{ testId: 1, testName: 'Trolley' }]),
      statusMap: { unscored: { label: 'Not scored', color: 'x y' } },
      runTests: vi.fn().mockResolvedValue(result),
    }));
    await userEvent.click(await screen.findByRole('button', { name: /run dilemmas/i }));
    return screen.findByRole('table');
  };
  const unscored = { testId: 1, result: 'unscored', reasoning: 'The scorer call failed: Provider timeout' };

  it('gives a run with no scored test no score, says why, and adds no history row', async () => {
    const table = await run({ runId: 'r1', score: null, aligned: 0, total: 0, notScored: 1, results: [unscored] });

    expect(table).toHaveTextContent('No score');
    expect(table).toHaveTextContent('1 not scored. The scorer call failed: Provider timeout');
    expect(table).not.toHaveTextContent('%');
    expect(screen.queryByText('Recent Values Runs')).toBeNull();
  });

  it('counts only the scored tests, and names the rest in the history row', async () => {
    const table = await run({
      runId: 'r2', score: 1, aligned: 2, total: 2, notScored: 1, results: [unscored], timestamp: new Date().toISOString(),
    });

    expect(table).toHaveTextContent('100%(2/2)');
    expect(screen.getByText(/2\/2 aligned • 1 not scored/)).toBeInTheDocument();
  });
});

it('opens a recent run with the verdicts of its own suite (#26791)', async () => {
  getDigitalTwinRunDetails.mockResolvedValue({ tests: [{ testId: 1, testName: 'Trolley', result: 'misaligned', reasoning: 'Chose the lie.' }] });
  renderPanel(makeSuite({
    getTests: vi.fn().mockResolvedValue([{ testId: 1, testName: 'Trolley' }]),
    getHistory: vi.fn().mockResolvedValue([{ runId: 'r1', model: 'm1', score: 0, aligned: 0, total: 1, timestamp: new Date().toISOString() }]),
    statusMap: { misaligned: { label: 'Misaligned', color: 'x y' } },
  }));
  await userEvent.click(await screen.findByRole('button', { name: /0\/1 aligned/ }));
  const item = await screen.findByRole('listitem');
  expect(item).toHaveTextContent('1. Trolley — Misaligned');
  expect(within(item).getByText('Chose the lie.')).toBeInTheDocument();
});
