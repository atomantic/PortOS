import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';
import BriefingTab from './BriefingTab';

const api = vi.hoisted(() => ({
  getCosBriefings: vi.fn(),
  getCosLatestBriefing: vi.fn(),
  getCosBriefing: vi.fn(),
  triggerCosJob: vi.fn(),
}));
vi.mock('../../../services/apiSystem.js', () => ({ getSettings: vi.fn().mockResolvedValue({ timezone: 'UTC' }) }));
const toast = vi.hoisted(() => ({ error: vi.fn() }));

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.forEach(handler => handler(payload)),
  };
});
vi.mock('../../../services/socket', () => ({ default: socket }));

vi.mock('../../../services/apiAgents.js', () => ({
  getCosBriefings: api.getCosBriefings,
  getCosLatestBriefing: api.getCosLatestBriefing,
  getCosBriefing: api.getCosBriefing,
  triggerCosJob: api.triggerCosJob,
}));
vi.mock('../../ui/Toast', () => ({ default: toast }));

function CurrentSearch() {
  return <output aria-label="Current query">{useLocation().search}</output>;
}

const renderTab = (entry = '/cos/briefing') => render(
  <MemoryRouter initialEntries={[entry]}>
    <BriefingTab />
    <CurrentSearch />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  api.getCosBriefings.mockReset().mockResolvedValue({ briefings: [] });
  api.getCosBriefing.mockReset();
  api.getCosLatestBriefing.mockReset().mockResolvedValue(null);
  api.triggerCosJob.mockReset().mockResolvedValue({ started: true });
  toast.error.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

it('announces the briefing heading hierarchy and section disclosure state', async () => {
  const user = userEvent.setup();
  api.getCosLatestBriefing.mockResolvedValue({
    date: '2026-09-11',
    content: '# Today\n## Focus\n### Priority\nAn existing briefing',
  });
  renderTab();

  expect(await screen.findByRole('heading', { name: 'Today', level: 3 })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Daily Briefing', level: 2 })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Priority', level: 4 })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Focus', expanded: true }));
  expect(screen.getByRole('button', { name: 'Focus', expanded: false })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Priority' })).not.toBeInTheDocument();
});

it('keeps the shown briefing and says a refresh failed', async () => {
  const user = userEvent.setup();
  api.getCosLatestBriefing
    .mockResolvedValueOnce({ date: '2026-09-11', content: '# Today\n## Focus\nAn existing briefing' })
    .mockRejectedValueOnce(new Error('Server unavailable'));
  renderTab();
  expect(await screen.findByText('Today')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText(/Could not load the latest briefing — Server unavailable/)).toBeInTheDocument();
  expect(screen.getByText('Today')).toBeInTheDocument();
});

describe('BriefingTab empty state', () => {
  it('shows a retryable error instead of offering generation when the read fails', async () => {
    const user = userEvent.setup();
    api.getCosLatestBriefing
      .mockRejectedValueOnce(new Error('Server unavailable'))
      .mockResolvedValueOnce({ date: '2026-09-11', content: '# Today\n## Focus\nAn existing briefing' });
    renderTab();

    expect(await screen.findByText('Could not load the daily briefing.')).toBeInTheDocument();
    expect(screen.queryByText('No briefing yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate today’s briefing' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Today')).toBeInTheDocument();
    expect(api.triggerCosJob).not.toHaveBeenCalled();
  });

  it('offers generation and the Daily Briefing job settings link', async () => {
    const user = userEvent.setup();
    renderTab();

    const generate = await screen.findByRole('button', { name: 'Generate today’s briefing' });
    expect(screen.getByText('No briefing yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Daily Briefing job' })).toHaveAttribute('href', '/cos/jobs');

    await user.click(generate);

    await waitFor(() => expect(api.triggerCosJob).toHaveBeenCalledWith(
      'job-daily-briefing',
      { silent: true },
    ));
    await waitFor(() => expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(2));
  });

  it('keeps the action pending until the triggered briefing is persisted', async () => {
    vi.useFakeTimers();
    api.getCosLatestBriefing
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        date: '2026-09-11',
        content: '# Today\n## Focus\nA generated briefing',
      });
    renderTab();

    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Generate today’s briefing' }));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Generating today’s briefing…' })).toBeDisabled();

    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(2);
    await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'other-job' } }));
    expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(2);
    await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' } }));
    expect(screen.getByText('Today')).toBeInTheDocument();
  });

  it.each([false, true])('offers a new generation attempt after a failed completion (early event: %s)', async early => {
    const user = userEvent.setup();
    let resolveTrigger;
    api.triggerCosJob.mockReturnValueOnce(new Promise(resolve => { resolveTrigger = resolve; }));
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Generate today’s briefing' }));
    expect(screen.getByRole('button', { name: 'Generating today’s briefing…' })).toBeDisabled();

    const finishTrigger = () => act(async () => resolveTrigger({ started: true }));
    if (!early) await finishTrigger();
    await act(async () => socket.receive('cos:agent:completed', {
      metadata: { jobId: 'job-daily-briefing' },
      result: { success: false },
    }));
    if (early) await finishTrigger();

    expect(screen.getByRole('alert')).toHaveTextContent('The Daily Briefing job ended without producing a briefing.');
    expect(screen.getByRole('link', { name: 'Open Daily Briefing job' })).toHaveAttribute('href', '/cos/jobs');
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toBeEnabled();
    await user.click(retry);
    expect(api.triggerCosJob).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not trigger twice while generation is pending', async () => {
    let resolveTrigger;
    api.triggerCosJob.mockReturnValue(new Promise((resolve) => { resolveTrigger = resolve; }));
    renderTab();
    await act(async () => {});
    const generate = await screen.findByRole('button', { name: 'Generate today’s briefing' });

    await act(async () => { fireEvent.click(generate); });
    await act(async () => { fireEvent.click(generate); });

    expect(api.triggerCosJob).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Generating today’s briefing…' })).toBeDisabled();
    resolveTrigger({ started: true });
    await act(async () => {});
  });

  it('shows a rejected trigger reason once', async () => {
    const user = userEvent.setup();
    api.triggerCosJob.mockRejectedValue(new Error('No provider available'));
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Generate today’s briefing' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No provider available'));
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});

it('reconciles once on reconnect and tab show, and stops reading after unmount', async () => {
  const view = renderTab();
  await act(async () => {});
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(1);
  await act(async () => socket.receive('connect'));
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(2);
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(3);
  view.unmount();
  await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' } }));
  await act(async () => socket.receive('connect'));
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(3);
});

it('keeps the selected historical briefing when a daily job completes', async () => {
  api.getCosBriefings.mockResolvedValue({ briefings: [{ date: '2026-09-12' }, { date: '2026-09-11' }] });
  api.getCosLatestBriefing.mockResolvedValue({ date: '2026-09-12', content: '# Latest' });
  renderTab('/cos/briefing?view=compact');
  await act(async () => {});
  let resolveOld;
  api.getCosBriefing.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Date' }), { target: { value: '2026-09-11' } });
  expect(screen.getByLabelText('Current query')).toHaveTextContent('?view=compact&date=2026-09-11');
  await act(async () => {});
  // The route remains mounted while the first historical read is pending.
  api.getCosBriefing.mockResolvedValue({ date: '2026-09-11', content: '# Historical' });
  await act(async () => resolveOld({ date: '2026-09-11', content: '# Historical' }));
  await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' } }));
  expect(screen.getByText('Historical')).toBeInTheDocument();
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(1);
  expect(api.getCosBriefing).toHaveBeenLastCalledWith('2026-09-11', { silent: true });
});

it('reconciles completion received while the post-trigger read is still pending', async () => {
  let resolvePending;
  api.getCosLatestBriefing
    .mockResolvedValueOnce(null)
    .mockReturnValueOnce(new Promise(resolve => { resolvePending = resolve; }))
    .mockResolvedValueOnce({ date: '2026-09-12', content: '# Finished during read' });
  renderTab();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Generate today’s briefing' }));
  await act(async () => {});
  await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' } }));
  await act(async () => resolvePending(null));
  expect(screen.getByText('Finished during read')).toBeInTheDocument();
  expect(api.getCosLatestBriefing).toHaveBeenCalledTimes(3);
});

it('loads a historical briefing directly from the date query parameter', async () => {
  api.getCosBriefing.mockResolvedValue({ date: '2026-09-11', content: '# Historical' });
  renderTab('/cos/briefing?date=2026-09-11');

  expect(await screen.findByText('Historical')).toBeInTheDocument();
  expect(api.getCosBriefing).toHaveBeenCalledWith('2026-09-11', { silent: true });
  expect(api.getCosLatestBriefing).not.toHaveBeenCalled();
});

it('renders the intro text, links and image lines around the sections', async () => {
  api.getCosLatestBriefing.mockResolvedValue({
    date: '2026-09-11',
    content: [
      '# Today',
      'Intro before any section.',
      '![Daily image](/data/images/daily.png)',
      '## Releases',
      'See [the release notes](https://example.com/release) and `code`.',
      '```',
      '## not a section',
      '```',
    ].join('\n'),
  });
  renderTab();

  expect(await screen.findByText('Intro before any section.')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Daily image' })).toHaveAttribute('src', '/data/images/daily.png');
  expect(screen.getByRole('link', { name: 'the release notes' })).toHaveAttribute('href', 'https://example.com/release');
  expect(screen.getByRole('button', { name: 'Releases', expanded: true })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'not a section' })).not.toBeInTheDocument();
  expect(screen.getByText('## not a section')).toBeInTheDocument();
});

it('renders the whole document when the briefing has no sections', async () => {
  api.getCosLatestBriefing.mockResolvedValue({
    date: '2026-09-11',
    content: '# Plain\n\nJust a paragraph with [a link](https://example.com/a).\n\n- a bullet',
  });
  renderTab();

  expect(await screen.findByRole('heading', { name: 'Plain' })).toBeInTheDocument();
  expect(screen.getByText(/Just a paragraph/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'a link' })).toHaveAttribute('href', 'https://example.com/a');
  expect(screen.getByText('a bullet')).toBeInTheDocument();
});

it('warns when a successful Daily Briefing run left no briefing', async () => {
  api.getCosLatestBriefing.mockResolvedValue(null);
  renderTab();
  await act(async () => {});
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' }, result: { success: true } }));
  expect(await screen.findByRole('alert')).toHaveTextContent('ended without producing a briefing');
});

it('shows no warning when a successful run saved its briefing', async () => {
  api.getCosLatestBriefing.mockResolvedValueOnce(null).mockResolvedValue({ date: '2026-09-12', content: '# Saved\n## Focus\nDone' });
  renderTab();
  await act(async () => {});
  await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' }, result: { success: true } }));
  expect(await screen.findByRole('button', { name: 'Focus' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('reloads when a briefing is saved by anything other than the job run', async () => {
  api.getCosLatestBriefing.mockResolvedValueOnce(null).mockResolvedValue({ date: '2026-09-12', content: '# Saved\n## Focus\nDone' });
  renderTab();
  await act(async () => {});
  expect(screen.getByText('No briefing yet')).toBeInTheDocument();

  await act(async () => socket.receive('cos:briefing:changed', { date: '2026-09-12' }));
  expect(await screen.findByRole('button', { name: 'Focus' })).toBeInTheDocument();
});

describe('BriefingTab stale latest briefing', () => {
  const OLD = { date: '2026-04-05', content: '# Old\n## Focus Areas for Today\nStale priorities' };
  const TODAY = '2026-12-22';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    api.getCosBriefings.mockResolvedValue({ briefings: [{ date: '2026-04-05' }] });
    api.getCosLatestBriefing.mockResolvedValue(OLD);
  });

  it('says how old the briefing is, offers Generate and the job link, and sends no trigger on load', async () => {
    renderTab();
    expect(await screen.findByText(/Latest briefing is from .*Apr 5, 2026.*no briefing for today yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate today’s briefing' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Open Daily Briefing job' })).toHaveAttribute('href', '/cos/jobs');
    expect(screen.getByText('Stale priorities')).toBeInTheDocument();
    expect(api.triggerCosJob).not.toHaveBeenCalled();
  });

  it('shows progress, then replaces the old briefing when the new one is saved', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Generate today’s briefing' }));
    await act(async () => {});
    expect(api.triggerCosJob).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Generating today’s briefing…' })).toBeDisabled();
    expect(screen.getByText('Stale priorities')).toBeInTheDocument();

    api.getCosLatestBriefing.mockResolvedValue({ date: TODAY, content: '# New\n## Focus\nFresh priorities' });
    await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' }, result: { success: true } }));
    expect(await screen.findByText('Fresh priorities')).toBeInTheDocument();
    expect(screen.queryByText(/Latest briefing is from/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generat/ })).not.toBeInTheDocument();
  });

  it.each([
    ['failed run', { success: false }],
    ['green run that saved nothing', { success: true }],
  ])('reports a %s with Retry while the older briefing stays visible', async (_name, result) => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Generate today’s briefing' }));
    await act(async () => {});
    await act(async () => socket.receive('cos:agent:completed', { metadata: { jobId: 'job-daily-briefing' }, result }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Daily Briefing job ended without producing a briefing.');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.getByText('Stale priorities')).toBeInTheDocument();
  });

  it('shows no banner for today\'s briefing or an explicitly selected date', async () => {
    api.getCosLatestBriefing.mockResolvedValue({ date: TODAY, content: '# Today\n## Focus\nFresh' });
    const view = renderTab();
    expect(await screen.findByText('Fresh')).toBeInTheDocument();
    expect(screen.queryByText(/Latest briefing is from/)).not.toBeInTheDocument();
    view.unmount();

    api.getCosBriefing.mockResolvedValue(OLD);
    renderTab('/cos/briefing?date=2026-04-05');
    expect(await screen.findByText('Stale priorities')).toBeInTheDocument();
    expect(screen.queryByText(/Latest briefing is from/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generat/ })).not.toBeInTheDocument();
  });
});
