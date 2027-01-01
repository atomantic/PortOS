import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
const state = vi.hoisted(() => ({ enabled: true }));
const api = vi.hoisted(() => ({
  listResearchReports: vi.fn(), getResearchReport: vi.fn(), previewResearch: vi.fn(), startResearch: vi.fn(), cancelResearch: vi.fn(), deleteResearchReport: vi.fn(),
  refreshResearch: vi.fn(), setResearchSchedule: vi.fn(), pinResearchReport: vi.fn(), checkResearchSources: vi.fn(),
}));
vi.mock('../../../services/apiResearch.js', () => api);
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn() }));
vi.mock('../../../hooks/useInstanceFeatures.js', () => ({ useInstanceFeatures: () => ({ features: [], error: null, isFeatureEnabled: () => state.enabled }) }));

import socket from '../../../services/socket';
import { getProviders } from '../../../services/apiProviders.js';
import ResearchTab from './ResearchTab';

const ID = '00000000-0000-4000-8000-000000000001';
const CLAUDE = { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude', enabled: true, webOnlyOneShot: true, models: ['claude-example-1'], defaultModel: 'claude-example-1' };
const CODEX = { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', enabled: true, webOnlyOneShot: false, models: ['example'], defaultModel: 'example' };
const version = (patch = {}) => ({ id: ID, status: 'complete', pinned: false, scheduled: false, sourceCount: 1, createdAt: '2026-01-01T10:00:00.000Z', ...patch });
const report = (patch = {}) => ({
  id: ID, seriesId: ID, pinned: false, scheduled: false, schedule: null, versions: [version({ status: patch.status ?? 'complete' })], question: 'Do otters hold hands?', depth: 'quick', providerId: 'claude-code', model: 'claude-example-1', effort: null, status: 'complete',
  sourceCount: 1, problem: null, runId: 'run-1', createdAt: '2026-01-01T10:00:00.000Z', finishedAt: '2026-01-01T10:05:00.000Z',
  sentPrompt: 'Do otters hold hands?\n\nInstructions', promptAdditions: [{ id: 'research-instructions', label: 'Research instructions', text: 'Instructions' }],
  body: 'They do [1].', sources: [{ number: 1, title: 'Example page', url: 'https://example.com/a', quote: 'They do.' }], rawText: null, ...patch,
});
const show = (path = '/brain/research') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/brain/research" element={<ResearchTab />} />
      <Route path="/brain/research/:reportId" element={<ResearchTab />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  state.enabled = true;
  getProviders.mockResolvedValue({ activeProvider: 'codex', providers: [CODEX, CLAUDE] });
  api.listResearchReports.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
});

describe('asking a question', () => {
  it('offers only agents that can run with web access alone, and starts nothing by itself', async () => {
    show();
    const provider = await screen.findByRole('combobox', { name: 'Provider' });
    await waitFor(() => expect(provider).toHaveValue('claude-code'));
    expect(within(provider).queryByRole('option', { name: /Codex/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    expect(api.startResearch).not.toHaveBeenCalled();
    expect(api.previewResearch).not.toHaveBeenCalled();
  });

  it('shows the exact prompt with its additions, then sends the question as written and opens its report', async () => {
    const question = ' Do otters hold hands? ';
    api.previewResearch.mockResolvedValue({ sentPrompt: `${question}\n\nInstructions`, promptAdditions: report().promptAdditions });
    api.startResearch.mockResolvedValue(report({ status: 'running' }));
    api.getResearchReport.mockResolvedValue(report({ status: 'running', body: null, sources: null, sourceCount: null }));
    show();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue('claude-code'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Question' }), { target: { value: question } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Depth' }), { target: { value: 'thorough' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview prompt' }));
    fireEvent.click(await screen.findByRole('button', { name: '+ Research instructions' }));
    expect(screen.getByText('Instructions', { exact: true })).toBeInTheDocument();
    expect(api.previewResearch).toHaveBeenCalledWith({ question, depth: 'thorough' }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Start research' }));
    expect(await screen.findByRole('button', { name: 'Cancel research' })).toBeInTheDocument();
    expect(api.startResearch).toHaveBeenCalledWith({ question, depth: 'thorough', providerId: 'claude-code', model: 'claude-example-1', effort: undefined }, { silent: true });
  });

  it('keeps an over-limit question, counts it and refuses to send it', async () => {
    show();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Provider' })).toHaveValue('claude-code'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Question' }), { target: { value: 'a'.repeat(4001) } });
    expect(screen.getByText(/1 character over the limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
  });

  it('is inactive while the feature is off', () => {
    state.enabled = false;
    show();
    expect(screen.getByRole('link', { name: 'Open Features' })).toHaveAttribute('href', '/settings/features');
    expect(api.listResearchReports).not.toHaveBeenCalled();
    expect(getProviders).not.toHaveBeenCalled();
  });
});

describe('the report list', () => {
  it('pages through reports and searches them on the server', async () => {
    api.listResearchReports.mockResolvedValue({ items: [report()], total: 45, limit: 20, offset: 0 });
    show();
    expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toHaveAttribute('href', `/brain/research/${ID}`);
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(api.listResearchReports).toHaveBeenLastCalledWith({ q: undefined, limit: 20, offset: 20 }, expect.anything()));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search reports' }), { target: { value: 'otters' } });
    await waitFor(() => expect(api.listResearchReports).toHaveBeenLastCalledWith({ q: 'otters', limit: 20, offset: 0 }, expect.anything()));
  });
});

describe('one report', () => {
  it('links each citation to its source, and each source to its page', async () => {
    api.getResearchReport.mockResolvedValue(report());
    show(`/brain/research/${ID}`);
    const source = await screen.findByRole('link', { name: 'Example page' });
    expect(source).toHaveAttribute('href', 'https://example.com/a');
    expect(source).toHaveAttribute('rel', 'noopener noreferrer');
    Element.prototype.scrollIntoView ??= () => {};
    fireEvent.click(screen.getByRole('button', { name: '[1]' }));
    expect(document.activeElement).toBe(source.closest('li'));
  });

  it('renders HTML, scripts, images and unsafe links inertly', async () => {
    const body = [
      '<script>window.hacked = true</script> <img src="https://example.com/track.png" onerror="alert(1)"> [1]',
      '![pixel](https://example.com/pixel.png) ![local](/api/brain/research)',
      '[run](javascript:alert(1)) [data](data:text/html,x) [inside](/api/settings) [protocol](//example.com) [good](https://example.com/ok)',
    ].join('\n\n');
    api.getResearchReport.mockResolvedValue(report({ body, sources: [{ number: 1, title: 'Bad page', url: 'javascript:alert(1)', quote: '<b>bold</b>' }] }));
    const { container } = show(`/brain/research/${ID}`);
    expect(await screen.findByText(/<script>window.hacked/)).toBeInTheDocument();
    expect(container.querySelector('script, img, iframe, b')).toBeNull();
    const article = screen.getByRole('article');
    const external = [...article.querySelectorAll('a[target="_blank"]')].map((link) => link.getAttribute('href'));
    expect(external).toEqual(['https://example.com/ok']);
    expect([...article.querySelectorAll('a')].map((link) => link.getAttribute('href')).filter((href) => /^(javascript|data|\/api|\/\/)/.test(href))).toEqual([]);
  });

  it('shows a partial answer as its raw text, and never as a finished report', async () => {
    api.getResearchReport.mockResolvedValue(report({ status: 'partial', body: null, sources: null, sourceCount: null, rawText: '<b>Just</b> text', problem: 'The answer has no source list.' }));
    show(`/brain/research/${ID}`);
    expect(await screen.findByText('<b>Just</b> text')).toBeInTheDocument();
    expect(screen.getByText(/The answer has no source list/)).toBeInTheDocument();
    expect(screen.getByText('Partial')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sources' })).not.toBeInTheDocument();
  });

  it('follows its own run over the socket, and can cancel it', async () => {
    api.getResearchReport.mockResolvedValue(report({ status: 'running', body: null, sources: null, sourceCount: null }));
    api.cancelResearch.mockResolvedValue({ ok: true });
    show(`/brain/research/${ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel research' }));
    expect(api.cancelResearch).toHaveBeenCalledWith(ID);
    const reads = api.getResearchReport.mock.calls.length;
    await act(async () => { socket.emit('brain:research:changed', { id: 'another', status: 'complete' }); });
    expect(api.getResearchReport).toHaveBeenCalledTimes(reads);
    api.getResearchReport.mockResolvedValue(report({ status: 'cancelled', body: null, sources: null, sourceCount: null }));
    await act(async () => { socket.emit('brain:research:changed', { id: ID, status: 'cancelled' }); });
    expect(await screen.findByText('This run was cancelled.')).toBeInTheDocument();
  });

  it('shows an unchecked report as not checked, checks it on request and follows the result', async () => {
    const source = (number, check) => ({ number, title: `Page ${number}`, url: `https://example.com/${number}`, quote: 'They do.', ...(check && { check }) });
    const sources = [source(1), source(2), source(3)];
    api.getResearchReport.mockResolvedValue(report({ body: 'They do [1].', sources }));
    api.checkResearchSources.mockResolvedValue({});
    show(`/brain/research/${ID}`);
    expect(await screen.findByText('Sources have not been checked.')).toBeInTheDocument();
    expect(screen.getAllByText('Not checked')).toHaveLength(3);
    expect(api.checkResearchSources).not.toHaveBeenCalled();
    api.getResearchReport.mockResolvedValue(report({ body: 'They do [1].', sources, checking: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Check sources' }));
    expect(await screen.findByText('Checking sources…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check sources' })).toBeDisabled();
    expect(api.checkResearchSources).toHaveBeenCalledWith(ID);

    const checkedAt = '2026-01-01T11:00:00.000Z';
    api.getResearchReport.mockResolvedValue(report({ checking: false, sources: [
      source(1, { result: 'found', excerpt: 'Yes, they do.', checkedAt }),
      source(2, { result: 'not_found', checkedAt }),
      source(3, { result: 'unchecked', reason: 'The page is too large.', checkedAt }),
    ] }));
    await act(async () => { socket.emit('brain:research:changed', { id: ID, status: 'complete' }); });
    expect(await screen.findByText('1 of 3 quotes found, 1 not found, 1 could not be checked')).toBeInTheDocument();
    for (const text of ['Quote found', 'Quote not found', 'Could not check', 'The page is too large.']) expect(screen.getByText(text, { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.getByText('They do', { exact: false, selector: 'p' })).toBeInTheDocument();
  });

  it('marks a citation number that points to no source', async () => {
    api.getResearchReport.mockResolvedValue(report({ body: 'They do [1, 7].' }));
    show(`/brain/research/${ID}`);
    expect(await screen.findByText('Citation [7] points to no source.')).toBeInTheDocument();
    expect(screen.getByText('[7: no source]')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /7/ })).not.toBeInTheDocument();
  });

  it('asks before it deletes a report, then returns to the list', async () => {
    api.getResearchReport.mockResolvedValue(report());
    api.deleteResearchReport.mockResolvedValue({ ok: true });
    show(`/brain/research/${ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete report' }));
    expect(api.deleteResearchReport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(api.deleteResearchReport).toHaveBeenCalledWith(ID, { versions: 'one' });
  });

  it('says so when the report does not exist', async () => {
    api.getResearchReport.mockRejectedValue(Object.assign(new Error('Report not found.'), { status: 404 }));
    show(`/brain/research/${ID}`);
    expect(await screen.findByText(/does not exist or was deleted/)).toBeInTheDocument();
  });
});

describe('following up and refreshing', () => {
  const OLD = '00000000-0000-4000-8000-000000000002';
  const two = [version({ createdAt: '2026-02-01T10:00:00.000Z', scheduled: true }), version({ id: OLD, pinned: true })];
  const source = (number, page, title) => ({ number, title, url: `https://example.com/${page}`, quote: 'They do.' });

  it('opens Ask with this report, and only for a report that has text', async () => {
    api.getResearchReport.mockResolvedValue(report());
    const { unmount } = show(`/brain/research/${ID}`);
    expect(await screen.findByRole('link', { name: 'Ask about this' })).toHaveAttribute('href', `/ask?report=${ID}`);
    unmount();
    api.getResearchReport.mockResolvedValue(report({ status: 'failed', body: null, sources: null, problem: 'Example' }));
    show(`/brain/research/${ID}`);
    expect(await screen.findByRole('button', { name: 'Research again' })).toBeEnabled();
    expect(screen.queryByRole('link', { name: 'Ask about this' })).not.toBeInTheDocument();
  });

  it('researches the question again and opens the new version', async () => {
    api.getResearchReport.mockImplementation(async (id) => (id === ID ? report() : report({ id: OLD, status: 'running', body: null, sources: null })));
    api.refreshResearch.mockResolvedValue(report({ id: OLD, status: 'running' }));
    show(`/brain/research/${ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Research again' }));
    expect(await screen.findByRole('button', { name: 'Cancel research' })).toBeInTheDocument();
    expect(api.refreshResearch).toHaveBeenCalledWith(ID);
  });

  it('has no schedule by default, names the provider and model beside it, and shows a skipped run', async () => {
    api.getResearchReport.mockResolvedValue(report());
    api.setResearchSchedule.mockResolvedValue({ schedule: { cadence: 'weekly', nextRunAt: '2026-01-08T10:00:00.000Z', skippedAt: null, skipReason: null } });
    show(`/brain/research/${ID}`);
    const schedule = await screen.findByRole('combobox', { name: 'Research again automatically' });
    expect(schedule).toHaveValue('');
    expect(schedule).toHaveAccessibleDescription(/claude-code, claude-example-1/);
    expect(api.setResearchSchedule).not.toHaveBeenCalled();
    fireEvent.change(schedule, { target: { value: 'weekly' } });
    await waitFor(() => expect(schedule).toHaveValue('weekly'));
    expect(api.setResearchSchedule).toHaveBeenCalledWith(ID, 'weekly');
    expect(schedule).toHaveAccessibleDescription(/Next run: /);
    fireEvent.change(schedule, { target: { value: '' } });
    await waitFor(() => expect(api.setResearchSchedule).toHaveBeenLastCalledWith(ID, null));

    api.getResearchReport.mockResolvedValue(report({ schedule: { cadence: 'weekly', nextRunAt: '2026-01-15T10:00:00.000Z', skippedAt: '2026-01-08T10:00:00.000Z', skipReason: 'Example provider is turned off.' } }));
    await act(async () => { socket.emit('brain:research:changed', { id: 'newest', status: 'complete', seriesId: ID }); });
    expect(await screen.findByText(/was skipped: Example provider is turned off\./)).toBeInTheDocument();
  });

  it('lists the versions, and shows what changed without a model', async () => {
    const after = report({ versions: two, body: 'They hold hands [1].\n\nThey also float [2].', sources: [source(1, 'a', 'Kept page'), source(2, 'new', 'New page')] });
    const before = report({ id: OLD, versions: two, body: 'They hold hands [1].\n\nThey never float [2].', sources: [source(1, 'a#top', 'Kept page'), source(2, 'gone', 'Gone page')] });
    api.getResearchReport.mockImplementation(async (id) => (id === ID ? after : before));
    show(`/brain/research/${ID}`);
    const changes = await screen.findByRole('region', { name: 'What changed' });
    const added = (await within(changes).findByRole('heading', { name: 'Added: 1 source' })).parentElement;
    expect(within(added).getByRole('link', { name: 'New page' })).toHaveAttribute('href', 'https://example.com/new');
    const removed = within(changes).getByRole('heading', { name: 'Removed: 1 source' }).parentElement;
    expect(within(removed).getByRole('link')).toHaveTextContent('Gone page');
    expect(changes).toHaveTextContent('They never float');
    expect(changes).toHaveTextContent('They also float');
    const versions = screen.getByRole('region', { name: 'Versions' });
    expect(within(versions).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([`/brain/research/${ID}`, `/brain/research/${OLD}`]);
    expect(within(versions).getByText('Pinned')).toBeInTheDocument();
  });

  it('pins a version, and can delete every version', async () => {
    api.getResearchReport.mockImplementation(async (id) => report({ id, versions: two }));
    api.pinResearchReport.mockResolvedValue(report({ pinned: true }));
    api.deleteResearchReport.mockResolvedValue({ ok: true });
    show(`/brain/research/${ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Pin this version' }));
    expect(await screen.findByRole('button', { name: 'Unpin this version' })).toBeInTheDocument();
    expect(api.pinResearchReport).toHaveBeenCalledWith(ID, true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete report' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete all 2 versions' }));
    expect(await screen.findByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(api.deleteResearchReport).toHaveBeenCalledWith(ID, { versions: 'all' });
  });
});
