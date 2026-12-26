import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecordTitles } from '../lib/recordTitles.js';

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
    off: (event, fn) => socketHandlers.get(event)?.delete(fn),
    emit: vi.fn(),
    connected: true,
  },
}));
const emitRun = async (payload) => act(async () => {
  for (const fn of socketHandlers.get('html-page-run:changed') || []) fn(payload);
});

vi.mock('../services/apiHtmlPages.js', () => ({
  listHtmlPageModels: vi.fn(),
  listHtmlPageRuns: vi.fn(),
  getHtmlPageRun: vi.fn(),
  startHtmlPageRuns: vi.fn(),
  deleteHtmlPageRun: vi.fn(),
  resumeHtmlPageRun: vi.fn(),
  getHtmlPageFilePath: vi.fn(),
  createHtmlStoryTask: vi.fn(),
  updateHtmlStoryTask: vi.fn(),
  deleteHtmlStoryTask: vi.fn(),
  htmlPageFileUrl: (id, index) => `/api/html-pages/runs/${id}/pages/${index}/file`,
}));
vi.mock('../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(async () => ({ annotations: {} })),
  setMediaAnnotation: vi.fn(async (key, patch) => ({ key, entry: { own: { authorName: '', starred: false, note: '', ...patch, updatedAt: '2026-11-22T12:00:00Z' }, others: [] } })),
}));
vi.mock('../lib/clipboard.js', () => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock('../components/htmlPages/HtmlPreviewFrame', () => ({
  default: ({ html, title, onExpand }) => (
    <div data-testid="frame" aria-label={title}>
      {html ? 'page' : 'empty'}
      {onExpand && <button type="button" onClick={onExpand} aria-label={`Open ${title} full size`}>open</button>}
    </div>
  ),
}));

// The real picker and its provider fetch are covered by their own suites; here it is two plain selects over what the page hands it.
vi.mock('../hooks/useProviderModels', async () => {
  const { useState } = await import('react');
  return {
    default: ({ filter = () => true }) => {
      const [selectedProviderId, setProviderId] = useState('');
      const [selectedModel, setSelectedModel] = useState('');
      const setSelectedProviderId = (id) => { setProviderId(id); setSelectedModel(id ? 'example-model' : ''); };
      const availableModels = selectedProviderId ? ['example-model'] : [];
      const providers = [
        { id: 'example-cli', name: 'Example CLI', type: 'cli', command: 'claude', toolFreeOneShot: true },
        { id: 'example-api', name: 'Example API', type: 'api' },
        { id: 'antigravity-cli', name: 'Antigravity CLI', type: 'cli', command: 'agy' },
        { id: 'antigravity-tui', name: 'Antigravity TUI', type: 'tui', command: 'agy' },
        { id: 'opencode-mtplx', name: 'OpenCode MTPLX', type: 'cli', command: 'opencode', mtplxBacked: true },
        { id: 'example-opencode', name: 'Other OpenCode', type: 'cli', command: 'opencode' },
        { id: 'openrouter', name: 'OpenRouter', type: 'api' },
        { id: 'example-tui', name: 'Example TUI', type: 'tui', command: 'claude' },
        { id: 'example-sandbox', name: 'Example Sandbox', type: 'cli', command: 'codex', authoringOneShot: true },
        { id: 'disabled-api', name: 'Disabled API', type: 'api', enabled: false },
      ].filter(filter);
      return { providers, loading: false, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel };
    },
  };
});
vi.mock('../components/ProviderModelSelector', () => ({
  default: ({ providers, selectedProviderId, selectedModel, availableModels, onProviderChange, onModelChange, onEffortChange, label, modelLabel, compose = true }) => (
    <div>
      <label>{label}
        <select value={selectedProviderId} onChange={(e) => onProviderChange(e.target.value)}>
          <option value="">—</option>
          {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          {compose && <option value="compose">Custom combination…</option>}
        </select>
      </label>
      <label>{modelLabel}
        <select value={selectedModel} onChange={(e) => onModelChange(e.target.value)}>
          {availableModels.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      <button type="button" onClick={() => onEffortChange('high')}>{`High effort for ${label}`}</button>
    </div>
  ),
}));

import HtmlPages from './HtmlPages';
import HtmlPageLaunch from './HtmlPageLaunch';
import { PLAYER_BRIDGE_SOURCE } from '../lib/htmlPreviewDoc';
import { HTML_STORY_BASELINE, HTML_STORY_BASELINE_V1, HTML_STORY_BASELINE_V2, HTML_STORY_DIRECTOR, HTML_STORY_LAST_RESORT_VARIATIONS, HTML_STORY_CHALLENGES } from '../../../server/lib/htmlStoryBench.js';
import { createHtmlStoryTask, deleteHtmlPageRun, deleteHtmlStoryTask, getHtmlPageFilePath, getHtmlPageRun, listHtmlPageModels, listHtmlPageRuns, resumeHtmlPageRun, startHtmlPageRuns, updateHtmlStoryTask } from '../services/apiHtmlPages.js';
import { copyToClipboard } from '../lib/clipboard.js';
import { listMediaAnnotations, setMediaAnnotation } from '../services/apiImageVideo.js';
import { htmlPageAnnotationKey } from '../lib/creativeAnnotationKeys.js';

const CATALOG = {
  models: [
    { backend: 'ollama', runtimeLabel: 'Ollama', modelId: 'example-a:7b', offline: false },
    { backend: 'ollama', runtimeLabel: 'Ollama', modelId: 'example-b:7b', offline: false },
  ],
  listErrors: [{ id: 'lmstudio', label: 'LM Studio', error: 'not reachable', offline: true }],
  defaultPages: ['Rain on Glass: droplets. Make it stunning.', 'Brass Orrery: clockwork. Make it stunning.', 'Ant Colony: nest. Make it stunning.', 'Geoboard: pegs', 'Parlour: a keyboard'],
  promptParts: { planBefore: 'Plan this page.\n\nBrief:\n', planAfter: '\n\nReply with only the plan.', before: 'Create one standalone HTML file.\n\n', planLabel: '\n\nBuild it from this plan:\n\n', after: '\n\nRules:\n- Everything inline.' },
  storyChallenges: HTML_STORY_CHALLENGES,
  pageCountMax: 5,
  briefMaxChars: 200,
};
const run = (id, modelId, extra = {}) => ({
  id, backend: 'ollama', modelId, pageCount: 2, themes: CATALOG.defaultPages.slice(0, 2), status: 'complete',
  progress: { done: 2, total: 2 }, createdAt: '2026-11-22T10:00:00Z', startedAt: '2026-11-22T10:00:00Z', finishedAt: '2026-11-22T10:02:00Z',
  detail: { summary: '2 of 2 pages pass every check' }, error: null,
  pages: [
    { theme: CATALOG.defaultPages[0], passed: 6, total: 6, elapsedMs: 1000, checks: [] },
    { theme: CATALOG.defaultPages[1], passed: 5, total: 6, elapsedMs: 2000, checks: [{ id: 'document', label: 'Complete HTML document', ok: false }], hitTokenLimit: true },
  ],
  ...extra,
});
const fullRun = (r) => ({ ...r, pages: r.pages.map((p) => ({ ...p, html: '<html></html>' })) });

function Probe() {
  const { pathname, search } = useLocation();
  return <><output aria-label="path">{pathname}</output><output aria-label="query">{search}</output></>;
}
const renderPage = (entry = '/html-pages') => render(<MemoryRouter initialEntries={[entry]}><HtmlPages /><Probe /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  socketHandlers.clear();
  listHtmlPageModels.mockResolvedValue(CATALOG);
  listHtmlPageRuns.mockResolvedValue([run('r1', 'example-a:7b'), run('r2', 'example-b:7b', { status: 'failed', error: 'model server went away', pages: [] })]);
  getHtmlPageRun.mockImplementation(async (id) => fullRun(id === 'r1' ? run('r1', 'example-a:7b') : run('r2', 'example-b:7b')));
});

describe('HtmlPages', () => {
  it('shows stored runs with their outcome, and stays quiet about runtimes that are not running', async () => {
    renderPage('/html-pages/runs');
    expect(await screen.findByText(/2 of 2 pages pass every check/)).toBeInTheDocument();
    expect(screen.getByText('model server went away')).toBeInTheDocument();
    expect(screen.queryByText(/Could not read/)).not.toBeInTheDocument();
    expect(screen.queryByText(/not running/)).not.toBeInTheDocument();
  });

  it('runs installed models picked in the shared picker, sending the briefs exactly as typed and only on submit', async () => {
    startHtmlPageRuns.mockResolvedValue([run('n1', 'example-a:7b', { status: 'queued' }), run('n2', 'example-b:7b', { status: 'queued' })]);
    renderPage();
    await screen.findByText('Models');
    expect(startHtmlPageRuns).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Pick a model to run/ })).toBeDisabled();

    // Installed models are offered per runtime beside the configured providers, with no separate checkbox list.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    expect(screen.getByRole('checkbox', { name: /Restricted \(HTML only, no write access\)/ })).toBeChecked();
    expect(screen.getByLabelText('Model 1')).toHaveValue('example-a:7b');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Provider 2'), { target: { value: 'installed:ollama' } });
    fireEvent.change(screen.getByLabelText('Model 2'), { target: { value: 'example-b:7b' } });

    fireEvent.change(screen.getByLabelText('Page 1'), { target: { value: '  A lighthouse at dusk\nwith a sweeping beam  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove page 3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run 2 models × 2 pages' }));

    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledTimes(1));
    expect(startHtmlPageRuns.mock.calls[0][0]).toEqual({
      models: [
        { backend: 'ollama', modelId: 'example-a:7b', allowTools: false },
        { backend: 'ollama', modelId: 'example-b:7b', allowTools: false },
      ],
      routes: [],
      pages: ['  A lighthouse at dusk\nwith a sweeping beam  ', CATALOG.defaultPages[1]],
    });
    // A queued run lands on the Runs tab.
    await waitFor(() => expect(screen.getByLabelText('path')).toHaveTextContent('/html-pages/runs'));
    expect(await screen.findAllByText('Queued')).toHaveLength(2);
  });

  it('offers all enabled providers including CLI, TUI, and custom combinations, and blocks the same pick twice', async () => {
    startHtmlPageRuns.mockImplementation(async (body) => body.routes.map((r, i) => run(`route-${i}`, r.model, { status: 'queued', backend: 'provider', route: { ...r, providerName: 'Antigravity TUI' } })));
    renderPage();
    await screen.findByText('Models');
    const picker = within(screen.getByLabelText('Provider 1'));
    expect(picker.getByRole('option', { name: 'Example API' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Antigravity CLI' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Antigravity TUI' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'OpenCode MTPLX' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Other OpenCode' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Example TUI' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Example Sandbox' })).toBeInTheDocument();
    expect(picker.getByRole('option', { name: 'Custom combination…' })).toBeInTheDocument();
    expect(picker.queryByRole('option', { name: 'Disabled API' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'antigravity-tui' } });
    fireEvent.click(screen.getByRole('button', { name: 'High effort for Provider 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Provider 2'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Provider 3'), { target: { value: 'installed:ollama' } });
    expect(screen.getByText('Already picked above.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run 3 models × 3 pages' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove model 3' }));

    fireEvent.click(screen.getByRole('button', { name: 'Run 2 models × 3 pages' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledTimes(1));
    expect(startHtmlPageRuns.mock.calls[0][0]).toMatchObject({
      models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }],
      routes: [{ providerId: 'antigravity-tui', model: 'example-model', effort: 'high', allowTools: true }],
    });
    expect(await screen.findByText(/Antigravity TUI · high/)).toBeInTheDocument();
  });

  it('shows both full prompts each page sends, the plan request and the page prompt that carries the plan, built from the brief being typed', async () => {
    renderPage();
    await screen.findByText('Models');
    fireEvent.change(screen.getByLabelText('Page 1'), { target: { value: 'A lighthouse' } });
    fireEvent.click(screen.getByText('Show the full prompts for each page'));
    const pre = (text) => screen.getAllByText((_, el) => el?.tagName === 'PRE' && el.textContent === text);
    expect(pre('Plan this page.\n\nBrief:\nA lighthouse\n\nReply with only the plan.')).toHaveLength(1);
    expect(pre("Create one standalone HTML file.\n\nA lighthouse\n\nBuild it from this plan:\n\n[the model's plan]\n\nRules:\n- Everything inline.")).toHaveLength(1);
  });

  it('blocks a blank or over-long brief instead of altering it, and shows the count', async () => {
    renderPage();
    await screen.findByText('Models');
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    const submit = screen.getByRole('button', { name: /Run 1 model/ });
    expect(submit).toBeEnabled();

    fireEvent.change(screen.getByLabelText('Page 1'), { target: { value: '   ' } });
    expect(submit).toBeDisabled();
    expect(screen.getByText('Write a brief for this page, or remove it.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Page 1'), { target: { value: 'x'.repeat(201) } });
    expect(submit).toBeDisabled();
    expect(screen.getByText('201 characters — the limit is 200.')).toBeInTheDocument();
    expect(screen.getByText('201/200')).toBeInTheDocument();
  });

  it('adds pages up to the cap and starts from the defaults again on reset', async () => {
    renderPage();
    await screen.findByText('Models');
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    expect(screen.queryByRole('button', { name: 'Add a page' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Page 5')).toHaveValue(CATALOG.defaultPages[4]);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to the defaults' }));
    expect(screen.queryByLabelText('Page 4')).not.toBeInTheDocument();
  });

  it('labels a finished run by what its pages scored, never just "Complete" for a run with no usable page', async () => {
    listHtmlPageRuns.mockResolvedValue([
      run('ok', 'example-ok:7b'),
      run('none', 'example-none:7b', { detail: { verdict: 'failed', summary: '0 of 2 pages pass every check' } }),
      run('some', 'example-some:7b', { detail: { verdict: 'partial', summary: '1 of 2 pages pass every check' } }),
    ]);
    renderPage('/html-pages/runs');
    expect(await screen.findByText('No usable pages')).toBeInTheDocument();
    expect(screen.getByText('Partial')).toBeInTheDocument();
    expect(screen.getAllByText('Complete')).toHaveLength(1);
  });

  it('puts the selection in the URL and renders every theme for every selected run side by side', async () => {
    renderPage('/html-pages/runs');
    await screen.findByText(/2 of 2 pages pass every check/);
    const [first] = screen.getAllByRole('button', { name: 'Compare' });
    fireEvent.click(first);
    expect(screen.getByLabelText('query')).toHaveTextContent('?compare=r1');
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(new URLSearchParams(screen.getByLabelText('query').textContent).get('compare')).toBe('r1,r2');

    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    await waitFor(() => expect(within(comparison).getAllByTestId('frame')).toHaveLength(4));
    expect(within(comparison).getByLabelText('example-a:7b — Brass Orrery')).toBeInTheDocument();
    expect(within(comparison).getByRole('link', { name: 'Download example-a:7b — Brass Orrery' })).toHaveAttribute('href', '/api/html-pages/runs/r1/pages/1/file');
    // Why a page scored low is shown under its frame, including a cut-off generation.
    expect(within(comparison).getAllByText('Failed: Complete HTML document').length).toBeGreaterThan(0);
    expect(within(comparison).getAllByText(/Stopped at the token limit/).length).toBeGreaterThan(0);
  });

  it('rates a gallery page good or bad with a note, filters by rating, and leaves a retried page unrated', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb) { this.cb = cb; }
      observe() { this.cb([{ isIntersecting: true }]); }
      disconnect() {}
    });
    const page = (theme, finishedAt) => ({ theme, passed: 6, total: 6, elapsedMs: 1000, bytes: 100, checks: [], finishedAt });
    const first = page('One', '2026-11-22T11:40:00Z');
    const failed = { ...page('Two', '2026-11-22T11:41:00Z'), passed: 3 };
    listHtmlPageRuns.mockResolvedValue([run('r1', 'example-a:7b', { pages: [first, failed] })]);
    const firstKey = htmlPageAnnotationKey('r1', 0, first);
    listMediaAnnotations.mockResolvedValue({ annotations: {
      [htmlPageAnnotationKey('r1', 1, failed)]: { own: { authorName: '', starred: false, rating: 'bad', note: 'Broken layout', updatedAt: '2026-11-22T11:50:00Z' }, others: [] },
    } });
    renderPage('/html-pages/gallery');

    const label = 'example-a:7b — page 1';
    fireEvent.click(await screen.findByRole('button', { name: `Good, ${label}` }));
    await waitFor(() => expect(setMediaAnnotation).toHaveBeenCalledWith(firstKey, { rating: 'good' }, { silent: true }));
    expect(screen.getByRole('button', { name: `Good, ${label}` })).toHaveAttribute('aria-pressed', 'true');
    expect(listMediaAnnotations).toHaveBeenCalledWith(expect.objectContaining({ kinds: ['html-page'] }));

    fireEvent.click(screen.getByRole('button', { name: `Add note, ${label}` }));
    const note = screen.getByRole('textbox', { name: `Note, ${label}` });
    fireEvent.change(note, { target: { value: 'Lovely motion' } });
    fireEvent.blur(note);
    await waitFor(() => expect(setMediaAnnotation).toHaveBeenCalledWith(firstKey, { note: 'Lovely motion' }, { silent: true }));

    // The second page was rated bad on another visit.
    expect(screen.getByRole('button', { name: 'Bad, example-a:7b — page 2' })).toHaveAttribute('aria-pressed', 'true');
    const filters = within(screen.getByRole('group', { name: 'Filter by rating' }));
    fireEvent.click(filters.getByRole('button', { name: /Bad/ }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('1 page')).toBeInTheDocument();
    fireEvent.click(filters.getByRole('button', { name: /Bad/ }));

    // A retry regenerates the failed page in the same slot: the new page starts unrated, its sibling keeps its rating.
    listHtmlPageRuns.mockResolvedValue([run('r1', 'example-a:7b', { pages: [first, page('Two', '2026-11-22T12:10:00Z')] })]);
    await emitRun({ id: 'r1' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bad, example-a:7b — page 2' })).toHaveAttribute('aria-pressed', 'false'));
    expect(screen.getByRole('button', { name: `Good, ${label}` })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Add note, example-a:7b — page 2' })).toBeInTheDocument();
  });

  it('shows every stored page in a gallery, newest first, with its model, time, tok/s and tokens, and filters by model', async () => {
    // Cards load their run's HTML once they scroll into view; this observer reports every card visible at once.
    const observed = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb) { this.cb = cb; }
      observe() { observed.push(this); this.cb([{ isIntersecting: true }]); }
      disconnect() {}
    });
    const page = (theme, extra) => ({ theme, passed: 6, total: 6, elapsedMs: 90_000, bytes: 30_000, checks: [], ...extra });
    listHtmlPageRuns.mockResolvedValue([
      run('new', 'example-a:7b', { finishedAt: '2026-11-22T12:00:00Z', pages: [
        page('One', { tokensPerSecond: 12.4, completionTokens: 13339, finishedAt: '2026-11-22T11:40:00Z' }),
        page('Two', { tokensPerSecond: 11.9, completionTokens: 9050, finishedAt: '2026-11-22T11:59:00Z' }),
      ] }),
      // Stored before pages recorded their own token count and finish time: dated by its run, counts shown as missing.
      run('old', 'example-b:7b', { finishedAt: '2026-11-20T09:00:00Z', pages: [page('Old', { tokensPerSecond: 40 }), page('Empty', { bytes: 0 })] }),
    ]);
    getHtmlPageRun.mockImplementation(async (id) => ({
      ...run(id, 'example-b:7b'),
      pages: [{ html: '<html>a</html>', prompt: 'old page prompt' }, { html: '<html>b</html>', planPrompt: 'plan request', plan: 'the plan', prompt: 'page prompt with the plan' }],
    }));
    renderPage('/html-pages?view=gallery');

    // The gallery's old deep link lands on the Gallery tab.
    await waitFor(() => expect(screen.getByLabelText('path')).toHaveTextContent('/html-pages/gallery'));
    expect(screen.getByLabelText('query')).not.toHaveTextContent('view');
    const cards = await screen.findAllByRole('listitem');
    expect(cards).toHaveLength(3);
    expect(cards.map((c) => within(c).getByText(/example-/).textContent)).toEqual(['example-a:7b', 'example-a:7b', 'example-b:7b']);
    expect(within(cards[0]).getByText('9,050')).toBeInTheDocument();
    expect(within(cards[0]).getByText('11.9')).toBeInTheDocument();
    expect(within(cards[1]).getByText('13,339')).toBeInTheDocument();
    expect(within(cards[2]).getAllByText('—')).toHaveLength(1);
    await waitFor(() => expect(screen.getAllByTestId('frame')).toHaveLength(3));
    // One read per run, shared by its cards.
    expect(getHtmlPageRun.mock.calls.map(([id]) => id).sort()).toEqual(['new', 'old']);

    // Every page downloads as its file and can hand over where that file is.
    expect(within(cards[0]).getByRole('link', { name: 'Download example-a:7b — page 2' })).toHaveAttribute('href', '/api/html-pages/runs/new/pages/1/file');
    getHtmlPageFilePath.mockResolvedValue({ path: '/example/data/html-pages/new/2-two.html', fileName: '2-two.html' });
    fireEvent.click(within(cards[0]).getByRole('button', { name: 'Copy the file path of example-a:7b — page 2' }));
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith('/example/data/html-pages/new/2-two.html', 'File path copied'));
    expect(getHtmlPageFilePath).toHaveBeenCalledWith('new', 1, { silent: true });

    // What the page was asked and what its model planned, each copyable for another model.
    fireEvent.click(within(cards[0]).getByText('Prompt and plan'));
    for (const [label, text] of [['plan request', 'plan request'], ['plan', 'the plan'], ['page prompt', 'page prompt with the plan']]) {
      fireEvent.click(within(cards[0]).getByRole('button', { name: `Copy the ${label} of example-a:7b — page 2` }));
      expect(copyToClipboard).toHaveBeenLastCalledWith(text, expect.stringMatching(/copied$/));
    }
    // A page stored before the plan step shows only its page prompt.
    fireEvent.click(within(cards[1]).getByText('Prompt and plan'));
    expect(within(cards[1]).queryByRole('button', { name: /Copy the plan of/ })).not.toBeInTheDocument();
    expect(within(cards[1]).getByRole('button', { name: 'Copy the page prompt of example-a:7b — page 1' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'ollama::example-b:7b' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Compare: the example-b:7b run' }));
    expect(new URLSearchParams(screen.getByLabelText('query').textContent).get('compare')).toBe('old');
    expect(screen.getByLabelText('path')).toHaveTextContent('/html-pages/gallery');
    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    expect(await within(comparison).findAllByTestId('frame')).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it('opens a page in the player at its own link, with its model, timing and prompt, and closes back to the gallery', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb) { this.cb = cb; }
      observe() { this.cb([{ isIntersecting: true }]); }
      disconnect() {}
    });
    const page = { theme: 'One', passed: 6, total: 6, elapsedMs: 60_000, planElapsedMs: 5_000, bytes: 30_000, completionTokens: 1200, checks: [], finishedAt: '2026-11-22T11:40:00Z' };
    listHtmlPageRuns.mockResolvedValue([run('film', 'example-a:7b', { storyChallenge: 'story-baseline-v3', pages: [page] })]);
    getHtmlPageRun.mockResolvedValue({ ...run('film', 'example-a:7b', { storyChallenge: 'story-baseline-v3' }), pages: [{ ...page, html: '<!doctype html><html><head><title>Example Film</title></head><body></body></html>', prompt: 'the page prompt' }] });
    render(
      <MemoryRouter initialEntries={['/html-pages/gallery']}>
        <Routes>
          <Route path="/html-pages/gallery" element={<HtmlPages />} />
          <Route path="/html-pages/gallery/:runId/:page" element={<HtmlPages />} />
        </Routes>
        <Probe />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Open example-a:7b — page 1 full size' }));
    expect(screen.getByLabelText('path')).toHaveTextContent('/html-pages/gallery/film/1');
    const player = await screen.findByRole('dialog', { name: 'Example Film' });
    const frame = await within(player).findByTitle('Example Film (example-a:7b — page 1)');
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: { source: PLAYER_BRIDGE_SOURCE, type: 'film' } }));
    expect(within(player).getByRole('region', { name: 'Cassette player: Example Film' })).toBeInTheDocument();
    expect(within(player).queryByRole('link', { name: 'Open full page' })).toBeNull();
    expect(within(player).getByText('1m 5s')).toBeInTheDocument();
    expect(within(player).getByText('1,200')).toBeInTheDocument();
    expect(within(player).getByLabelText('0:00 of 2:30')).toBeInTheDocument();
    expect(within(player).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(within(player).getByRole('button', { name: 'Restart' })).toBeInTheDocument();
    expect(within(player).getByText('the page prompt')).toBeInTheDocument();
    expect(within(player).getByTitle('Example Film (example-a:7b — page 1)')).toHaveAttribute('allow', expect.stringContaining('autoplay'));
    fireEvent.click(within(player).getByRole('button', { name: 'Copy link' }));
    expect(copyToClipboard).toHaveBeenLastCalledWith(expect.stringMatching(/\/html-pages\/gallery\/film\/1$/), 'Link copied');
    fireEvent.click(within(player).getByRole('button', { name: 'Close player' }));
    expect(screen.getByLabelText('path')).toHaveTextContent(/^\/html-pages\/gallery$/);
    expect(screen.queryByRole('dialog')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('opens an interactive page without a transport in a separate sandboxed full-page tab', async () => {
    const html = '<title>Example garden</title><button>Plant a seed</button>';
    getHtmlPageRun.mockResolvedValue({ ...run('garden', 'example-a:7b'), pages: [{ html, bytes: html.length, checks: [] }] });
    const { unmount } = render(
      <MemoryRouter initialEntries={['/html-pages/gallery/garden/1']}>
        <Routes><Route path="/html-pages/gallery/:runId/:page" element={<HtmlPages />} /></Routes>
      </MemoryRouter>,
    );
    const frame = await screen.findByTitle('Example garden (example-a:7b — page 1)');
    await act(async () => {}); // the page starts to listen for messages in an effect
    const interactive = { source: PLAYER_BRIDGE_SOURCE, type: 'interactive' };
    fireEvent(window, new MessageEvent('message', { source: window, data: interactive }));
    expect(screen.queryByRole('link', { name: 'Open full page' })).toBeNull();
    fireEvent(window, new MessageEvent('message', { source: frame.contentWindow, data: interactive }));
    const launch = screen.getByRole('link', { name: 'Open full page' });
    expect(launch).toHaveAttribute('target', '_blank');
    expect(launch).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('region', { name: /^Cassette player/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();

    const href = launch.getAttribute('href');
    expect(href).toBe('/html-pages/gallery/garden/1/launch');
    unmount();
    listHtmlPageRuns.mockClear();
    render(
      <MemoryRouter initialEntries={[href]}>
        <Routes><Route path="/html-pages/gallery/:runId/:page/launch" element={<HtmlPageLaunch />} /></Routes>
      </MemoryRouter>,
    );
    const launched = await screen.findByTitle('Example garden');
    expect(launched).toHaveAttribute('sandbox', 'allow-scripts');
    expect(launched).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(launched.srcdoc).toContain("default-src 'none'");
    expect(launched.srcdoc).toContain('Plant a seed');
    expect(launched.srcdoc).not.toContain(PLAYER_BRIDGE_SOURCE);
    await waitFor(() => expect(getRecordTitles()[href]).toBe('Example garden'));
    expect(listHtmlPageRuns).not.toHaveBeenCalled();
  });

  it('retries a page that failed a check from its gallery card', async () => {
    const withBytes = (r) => ({ ...r, pages: r.pages.map((p) => ({ ...p, bytes: 5000 })) });
    listHtmlPageRuns.mockResolvedValue([withBytes(run('r1', 'example-a:7b'))]);
    resumeHtmlPageRun.mockResolvedValue(withBytes({ ...run('r1', 'example-a:7b'), pages: [run('r1', 'x').pages[0], { ...run('r1', 'x').pages[1], passed: 6 }] }));
    renderPage('/html-pages/gallery');
    fireEvent.click(await screen.findByRole('button', { name: /Retry/ }));
    await waitFor(() => expect(resumeHtmlPageRun).toHaveBeenCalledWith('r1', { silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull());
  });

  it('shows failed pages in the gallery even when the model produced no HTML', async () => {
    const errors = ['CLI run timed out', 'Model reached its output limit', 'Process exited with code 2'];
    listHtmlPageRuns.mockResolvedValue([
      run('failed', 'example-failed:7b', {
        status: 'failed',
        pages: errors.map((error) => ({ bytes: 0, error, passed: 0, total: 6 })),
      }),
    ]);

    renderPage('/html-pages/gallery');
    const cards = await screen.findAllByRole('listitem');
    expect(cards).toHaveLength(errors.length);
    for (const [index, error] of errors.entries()) {
      expect(within(cards[index]).getByRole('status')).toHaveTextContent(error);
      expect(within(cards[index]).queryByRole('link', { name: /Download/ })).not.toBeInTheDocument();
    }
  });

  it('restores a comparison from a deep link', async () => {
    renderPage('/html-pages/runs?compare=r2');
    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    expect(await within(comparison).findAllByTestId('frame')).toHaveLength(2);
    expect(getHtmlPageRun).toHaveBeenCalledWith('r2', expect.anything());
  });

  it('prunes a deleted run from the comparison and still shows the survivors', async () => {
    getHtmlPageRun.mockImplementation(async (id) => {
      if (id === 'gone') throw Object.assign(new Error('Run not found'), { status: 404, code: 'NOT_FOUND' });
      return fullRun(run(id, 'example-a:7b'));
    });
    renderPage('/html-pages/runs?compare=gone,r1');
    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    expect(await within(comparison).findAllByTestId('frame')).toHaveLength(2);
    await waitFor(() => expect(new URLSearchParams(screen.getByLabelText('query').textContent).get('compare')).toBe('r1'));
    expect(screen.queryByText(/Could not load the selected runs/i)).not.toBeInTheDocument();
  });

  it('retries a failed comparison load in place', async () => {
    getHtmlPageRun.mockRejectedValueOnce(new Error('boom'));
    renderPage('/html-pages/runs?compare=r1');
    const alert = (await screen.findAllByRole('alert')).find((el) => /selected runs/.test(el.textContent));
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    expect(await within(comparison).findAllByTestId('frame')).toHaveLength(2);
  });

  it('keeps typed briefs when a later model-catalog read fails', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Page 1'), { target: { value: 'My unsaved brief' } });
    listHtmlPageModels.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { for (const fn of socketHandlers.get('providers:changed')) fn({}); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load installed models');
    expect(screen.getByLabelText('Page 1')).toHaveValue('My unsaved brief');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Page 1')).toHaveValue('My unsaved brief');
  });

  it('keeps a loaded comparison when a later read fails', async () => {
    renderPage('/html-pages/runs?compare=r1');
    const comparison = await screen.findByRole('region', { name: 'Comparison' });
    await within(comparison).findAllByTestId('frame');
    getHtmlPageRun.mockRejectedValueOnce(new Error('offline'));
    await emitRun({ id: 'r1' });
    expect(within(screen.getByRole('region', { name: 'Comparison' })).getAllByTestId('frame')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'Comparison' })).getByRole('alert')).toHaveTextContent('selected runs');
  });

  it('clears a failed comparison without editing the URL', async () => {
    getHtmlPageRun.mockRejectedValue(new Error('boom'));
    renderPage('/html-pages/runs?compare=r1');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear comparison' }));
    await waitFor(() => expect(screen.getByLabelText('query')).not.toHaveTextContent('compare'));
    expect(screen.queryByRole('button', { name: 'Clear comparison' })).not.toBeInTheDocument();
  });

  it('refetches the list when a run changes, so progress arrives without polling', async () => {
    renderPage('/html-pages/runs');
    await screen.findByText(/2 of 2 pages pass every check/);
    listHtmlPageRuns.mockResolvedValue([run('r1', 'example-a:7b', { status: 'generating', progress: { done: 1, total: 2 } })]);
    await emitRun({ id: 'r1' });
    expect(await screen.findByText('Generating 1/2')).toBeInTheDocument();
  });

  it('asks before deleting, then removes the run and drops it from the comparison', async () => {
    deleteHtmlPageRun.mockResolvedValue({ id: 'r1', deleted: true });
    renderPage('/html-pages/runs?compare=r1');
    await screen.findByText(/2 of 2 pages pass every check/);
    fireEvent.click(screen.getByRole('button', { name: 'Delete the example-a:7b run' }));
    expect(deleteHtmlPageRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete run' }));
    await waitFor(() => expect(deleteHtmlPageRun).toHaveBeenCalledWith('r1', expect.anything()));
    await waitFor(() => expect(screen.queryByText(/2 of 2 pages pass every check/)).not.toBeInTheDocument());
    // The router commits location inside startTransition, which can land after the urgent list update
    // because the delete resolves outside act(); wait for it rather than reading it synchronously.
    await waitFor(() => expect(screen.getByLabelText('query')).not.toHaveTextContent('compare'));
  });

  it('offers Resume on a failed run, Retry on a finished one with a failing page, and shows it queued again', async () => {
    resumeHtmlPageRun.mockResolvedValue(run('r2', 'example-b:7b', { status: 'queued', pages: [] }));
    renderPage('/html-pages/runs');
    await screen.findByText('model server went away');
    expect(screen.queryByRole('button', { name: 'Resume the example-a:7b run' })).not.toBeInTheDocument();
    // example-a finished, but one of its pages failed a check.
    expect(screen.getByRole('button', { name: 'Retry the example-a:7b run' })).toHaveTextContent('Retry failed pages');
    fireEvent.click(screen.getByRole('button', { name: 'Resume the example-b:7b run' }));
    await waitFor(() => expect(resumeHtmlPageRun).toHaveBeenCalledWith('r2', expect.anything()));
    await waitFor(() => expect(screen.queryByText('model server went away')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Resume the example-b:7b run' })).not.toBeInTheDocument();
  });
});


describe('tool access', () => {
  it('starts a known CLI with tools, a gateway restricted, and keeps a per-run override', async () => {
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Provider 1'), { target: { value: 'antigravity-cli' } });
    const box = screen.getByRole('checkbox', { name: /Restricted \(HTML only, no write access\)/ });
    expect(box).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'openrouter' } });
    expect(screen.getByRole('checkbox', { name: /Restricted \(HTML only, no write access\)/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'opencode-mtplx' } });
    expect(screen.getByRole('checkbox', { name: /Restricted \(HTML only, no write access\)/ })).toBeDisabled();
    expect(screen.getByText('OpenCode on MTPLX is always tool-free.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'antigravity-cli' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Restricted \(HTML only, no write access\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 3 pages' }));
    await waitFor(() => expect(startHtmlPageRuns.mock.calls[0][0].routes[0].allowTools).toBe(false));
  });
});

describe('animated story presets', () => {
  it('previews the selected music video length and queues that exact cut without a seed', async () => {
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    const challenge = await screen.findByLabelText('Challenge');
    const initial = 'story-beat-video-v2-75s';
    expect(within(challenge).getByRole('option', { name: 'Beat-aware music video (45–90 s)' })).toHaveValue(initial);
    fireEvent.change(challenge, { target: { value: initial } });
    expect(screen.getByRole('heading', { name: 'Beat-aware music video' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Creative seed')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Show the full prompt'));
    expect(screen.getByText(/window.renderAudio/)).toHaveTextContent('3,600,000 sample frames');
    const length = screen.getByLabelText('Music video length');
    expect(length).toHaveValue('75');
    expect(within(length).getAllByRole('option')).toHaveLength(46);
    fireEvent.change(length, { target: { value: '63' } });
    const storyChallenge = 'story-beat-video-v2-63s';
    expect(challenge).toHaveValue(storyChallenge);
    expect(screen.getByText(/window.renderAudio/)).toHaveTextContent('make it exactly 63 seconds');
    expect(screen.getByText(/window.renderAudio/)).toHaveTextContent('3,024,000 sample frames');
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 1 page' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledWith(
      { models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }], routes: [], storyChallenge }, { silent: true },
    ));
  });

  it('previews the full locked baseline but queues by versioned id', async () => {
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    const challenge = await screen.findByLabelText('Challenge');
    for (const seconds of [30, 60, 90, 150]) {
      expect(within(challenge).getByRole('option', { name: `The Last Resort: fixed benchmark (${seconds} s)` })).toBeInTheDocument();
      expect(within(challenge).getByRole('option', { name: `The Last Resort: variations (${seconds} s)` })).toBeInTheDocument();
    }
    expect(within(challenge).getByRole('option', { name: 'Animated story: model directs' })).toBeInTheDocument();
    expect(within(challenge).queryByRole('option', { name: 'Animated story: fixed benchmark' })).not.toBeInTheDocument();
    fireEvent.change(challenge, { target: { value: HTML_STORY_BASELINE } });
    expect(screen.getByRole('heading', { name: 'The Last Resort' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Page 1')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Show the full prompt'));
    expect(screen.getByText(/window.renderAudio/)).toHaveTextContent('1,440,000 sample frames');
    expect(screen.getByText(/__MUSIC_CHOICE__/)).toBeInTheDocument();
    expect(screen.getByText(/EXECUTE LAST_RESORT/)).toBeInTheDocument();
    expect(startHtmlPageRuns).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 1 page' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledWith(
      { models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }], routes: [], storyChallenge: HTML_STORY_BASELINE }, { silent: true },
    ));
  });

  it('saves a task of its own from the library, runs it by id, and edits or deletes it in place', async () => {
    const id = 'custom-0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const saved = { id, custom: true, mode: 'director', durationSec: 40, musicChoice: true, label: 'Paper Boats (40 s)', runLabel: 'Paper Boats', brief: 'Boats cross a flooded street.' };
    createHtmlStoryTask.mockResolvedValue(saved);
    updateHtmlStoryTask.mockResolvedValue({ ...saved, brief: 'Boats at dawn.' });
    deleteHtmlStoryTask.mockResolvedValue({ id });
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    fireEvent.click(await screen.findByText('Task library'));
    expect(within(screen.getByRole('region', { name: 'Built-in tasks' })).getByText('The Last Resort: fixed benchmark (30 s)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New task' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Paper Boats' } });
    fireEvent.change(screen.getByLabelText('Length (s)'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Seed the models direct' }));
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: 'Boats cross a flooded street.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save task' }));
    await waitFor(() => expect(screen.getByLabelText('Challenge')).toHaveValue(id));
    expect(createHtmlStoryTask).toHaveBeenCalledWith({ title: 'Paper Boats', mode: 'director', durationSec: 40, brief: 'Boats cross a flooded street.' }, { silent: true });
    expect(screen.getByLabelText('Creative seed')).toHaveValue('Boats cross a flooded street.');

    fireEvent.click(screen.getByRole('button', { name: 'Edit Paper Boats' }));
    fireEvent.change(screen.getByLabelText('Seed'), { target: { value: 'Boats at dawn.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByLabelText('Creative seed')).toHaveValue('Boats at dawn.'));
    expect(updateHtmlStoryTask).toHaveBeenCalledWith(id, { title: 'Paper Boats', mode: 'director', durationSec: 40, brief: 'Boats at dawn.' }, { silent: true });

    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 1 page' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledWith(
      { models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }], routes: [], storyChallenge: id, pages: ['Boats at dawn.'] }, { silent: true },
    ));
  });

  it('deletes a task of its own from the library and clears it from the picker', async () => {
    const id = 'custom-0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
    const own = { id, custom: true, mode: 'fixed', durationSec: 40, musicChoice: true, label: 'Paper Boats (40 s)', runLabel: 'Paper Boats', brief: 'Boats.' };
    listHtmlPageModels.mockResolvedValueOnce({ ...await listHtmlPageModels(), storyChallenges: [...(await listHtmlPageModels()).storyChallenges, own] });
    deleteHtmlStoryTask.mockResolvedValue({ id });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Challenge'), { target: { value: id } });
    fireEvent.click(screen.getByText('Task library'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Paper Boats' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByLabelText('Challenge')).toHaveValue(''));
    expect(deleteHtmlStoryTask).toHaveBeenCalledWith(id, { silent: true });
    expect(screen.queryByRole('option', { name: 'Paper Boats (40 s)' })).not.toBeInTheDocument();
  });

  it('keeps a distinct editable seed for Director without losing the custom pages', async () => {
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Page 1'), { target: { value: 'Keep this custom draft' } });
    fireEvent.change(screen.getByLabelText('Challenge'), { target: { value: HTML_STORY_DIRECTOR } });
    fireEvent.change(screen.getByLabelText('Creative seed'), { target: { value: '  Last train through a blue city.  ' } });
    fireEvent.change(screen.getByLabelText('Challenge'), { target: { value: '' } });
    expect(screen.getByLabelText('Page 1')).toHaveValue('Keep this custom draft');
    fireEvent.change(screen.getByLabelText('Challenge'), { target: { value: HTML_STORY_DIRECTOR } });
    expect(screen.getByLabelText('Creative seed')).toHaveValue('  Last train through a blue city.  ');
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 1 page' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledWith({
      models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }], routes: [], storyChallenge: HTML_STORY_DIRECTOR, pages: ['  Last train through a blue city.  '],
    }, { silent: true }));
  });

  it('starts The Last Resort variations from its own seed and can restore that seed', async () => {
    startHtmlPageRuns.mockResolvedValue([]);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Challenge'), { target: { value: HTML_STORY_LAST_RESORT_VARIATIONS } });
    const seed = screen.getByLabelText('Creative seed');
    expect(seed.value).toContain('The Last Resort');
    expect(seed.value).toContain('EXECUTE LAST_RESORT');
    const canonical = seed.value;
    fireEvent.change(seed, { target: { value: 'Night rain only.' } });
    fireEvent.change(screen.getByLabelText('Challenge'), { target: { value: HTML_STORY_DIRECTOR } });
    expect(screen.getByLabelText('Creative seed').value).toMatch(/Invent an original/);
    fireEvent.change(screen.getByLabelText('Challenge'), { target: { value: HTML_STORY_LAST_RESORT_VARIATIONS } });
    expect(screen.getByLabelText('Creative seed')).toHaveValue('Night rain only.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset seed' }));
    expect(screen.getByLabelText('Creative seed')).toHaveValue(canonical);
    fireEvent.change(screen.getByLabelText('Creative seed'), { target: { value: 'Night rain only.' } });
    fireEvent.change(screen.getByLabelText('Provider 1'), { target: { value: 'installed:ollama' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run 1 model × 1 page' }));
    await waitFor(() => expect(startHtmlPageRuns).toHaveBeenCalledWith({
      models: [{ backend: 'ollama', modelId: 'example-a:7b', allowTools: false }], routes: [], storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS, pages: ['Night rain only.'],
    }, { silent: true }));
  });

  it('labels a stored Relay Nine run separately from The Last Resort', async () => {
    listHtmlPageRuns.mockResolvedValue([
      run('r1', 'example-a:7b', { storyChallenge: HTML_STORY_BASELINE_V1 }),
      run('r2', 'example-b:7b', { storyChallenge: HTML_STORY_BASELINE_V2, pages: [{ html: "window.__MUSIC_CHOICE__ = ['web-audio'];" }] }),
      run('r4', 'example-b:7b', { storyChallenge: HTML_STORY_BASELINE, modelId: 'example-d:7b' }),
      run('r3', 'example-a:7b', { storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS, modelId: 'example-c:7b' }),
    ]);
    renderPage('/html-pages/runs');
    expect(await screen.findByText(/Story baseline v1/)).toBeInTheDocument();
    expect(screen.getByText(/The Last Resort \(50 s\)/)).toBeInTheDocument();
    expect(screen.getByText('Music: In-document Web Audio')).toBeInTheDocument();
    expect(screen.getByText(/ollama · The Last Resort \(30 s\) ·/)).toBeInTheDocument();
    expect(screen.getByText(/The Last Resort variations/)).toBeInTheDocument();
  });
});
