import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { cancelEditorialChecksRun, getEditorialChecksRunStatus, patchEditorialCheck, startEditorialChecksRun, updatePipelineSeries } from '../services/apiPipeline.js';
import PipelineEditorialChecks from './PipelineEditorialChecks';

// The catalog loads global checks; findings load per-series. Resolve both with
// minimal data so the page renders the two-column body (#1611 responsive switch).
const getEditorialChecks = vi.fn();
const listPipelineSeries = vi.fn();
const getPipelineManuscriptReview = vi.fn();

vi.mock('../services/apiPipeline.js', () => ({
  listPipelineSeries: (...a) => listPipelineSeries(...a),
  updatePipelineSeries: vi.fn(),
  getEditorialChecks: (...a) => getEditorialChecks(...a),
  patchEditorialCheck: vi.fn(),
  createEditorialCustomCheck: vi.fn(),
  updateEditorialCustomCheck: vi.fn(),
  deleteEditorialCustomCheck: vi.fn(),
  previewEditorialCustomCheck: vi.fn(),
  startEditorialChecksRun: vi.fn(),
  cancelEditorialChecksRun: vi.fn(),
  getEditorialChecksRunStatus: vi.fn(),
  editorialChecksRunSseUrl: () => '',
  getPipelineManuscriptReview: (...a) => getPipelineManuscriptReview(...a),
}));

vi.mock('../hooks/usePipelineProgress', () => ({
  usePipelineProgress: () => ({ latest: null, closed: false }),
}));

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'p1', name: 'Example provider' }),
}));

vi.mock('../components/pipeline/editorial/EditorialFindingsTriage', () => ({ default: () => <div>findings-triage</div> }));
vi.mock('../components/pipeline/editorial/EditorialHealthPanel', () => ({ default: () => <div>health-panel</div> }));
vi.mock('../components/ProviderModelSelector', () => ({ default: () => <div>provider-selector</div> }));
vi.mock('../components/ui/Toast');

function renderPage(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/pipeline/editorial-checks${search}`]}>
      <PipelineEditorialChecks />
    </MemoryRouter>,
  );
}

describe('PipelineEditorialChecks responsive switch (#1611)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEditorialChecks.mockResolvedValue({ checks: [] });
    listPipelineSeries.mockResolvedValue([]);
    getEditorialChecksRunStatus.mockResolvedValue({ active: false });
    getPipelineManuscriptReview.mockResolvedValue({ comments: [] });
  });

  it('renders a mobile-only Catalog/Findings tablist that toggles which section is visible', async () => {
    renderPage();

    const tablist = await screen.findByRole('tablist', { name: /editorial sections/i });
    // The switch (a shared TabPills) is wrapped in an `lg:hidden` div so it only
    // appears below the breakpoint where the two columns stack. The scroll bar
    // sits between the tablist and that div.
    expect(tablist.closest('.lg\\:hidden')).toHaveClass('lg:hidden');

    const catalogTab = screen.getByRole('tab', { name: 'Catalog' });
    const findingsTab = screen.getByRole('tab', { name: 'Findings' });

    // Findings is the default mobile tab (primary triage task on small screens).
    expect(findingsTab).toHaveAttribute('aria-selected', 'true');
    expect(catalogTab).toHaveAttribute('aria-selected', 'false');

    // The Catalog <section> heading is the one stacked-hidden on mobile.
    const catalogHeading = screen.getByRole('heading', { name: 'Catalog' });
    const findingsHeading = screen.getByRole('heading', { name: 'Findings' });
    const catalogSection = catalogHeading.closest('[role="tabpanel"]');
    const findingsSection = findingsHeading.closest('[role="tabpanel"]');

    // Both columns always reappear on lg+; only the small-screen visibility flips.
    expect(catalogSection).toHaveClass('lg:block');
    expect(findingsSection).toHaveClass('lg:block');

    // Default: findings shown, catalog hidden below lg.
    expect(findingsSection).not.toHaveClass('hidden');
    expect(catalogSection).toHaveClass('hidden');

    fireEvent.click(catalogTab);

    await waitFor(() => expect(catalogTab).toHaveAttribute('aria-selected', 'true'));
    expect(findingsTab).toHaveAttribute('aria-selected', 'false');
    expect(catalogSection).not.toHaveClass('hidden');
    expect(findingsSection).toHaveClass('hidden');
  });

  it('finds a late check and runs the full selection once across scopes and filters', async () => {
    const dual = { id: 'dual', label: 'Shared names', scopes: ['noun', 'issue'], enabled: true };
    const last = { id: 'last', label: 'Final review', description: 'Compare the closing argument', scope: 'series', enabled: true };
    const disabled = { id: 'off', label: 'Disabled review', scope: 'series', enabled: false };
    const filler = Array.from({ length: 24 }, (_, i) => ({ id: `scene-${i}`, label: `Scene ${i}`, enabled: true, scope: 'scene' }));
    getEditorialChecks.mockResolvedValue({ checks: [dual, ...filler, disabled, last] });
    startEditorialChecksRun.mockResolvedValue({ started: true });
    cancelEditorialChecksRun.mockResolvedValue({});
    renderPage('?series=example');
    fireEvent.click(await screen.findByRole('tab', { name: 'Catalog' }));
    const nounSelection = screen.getByRole('checkbox', { name: /Select Shared names.*Noun/ });
    fireEvent.click(nounSelection);
    expect(screen.getByRole('checkbox', { name: /Select Shared names.*Issue/ })).toBeChecked();

    const query = screen.getByRole('searchbox', { name: 'Search checks' });
    fireEvent.change(query, { target: { value: ' CLOSING argument ' } });
    expect(screen.queryByRole('checkbox', { name: /Shared names/ })).toBeNull();
    expect(screen.getByText('1 selected check is hidden by filters.')).toBeVisible();
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Final review/ }));
    fireEvent.change(query, { target: { value: 'review' } });
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'series' } });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'disabled' } });
    expect(screen.getByRole('checkbox', { name: /Select Disabled review/ })).toBeDisabled();
    expect(screen.getByText('2 selected checks are hidden by filters.')).toBeVisible();
    fireEvent.change(query, { target: { value: 'unmatched' } });
    expect(screen.getByText('No checks match these filters.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('No editorial checks are registered.')).toBeNull();
    expect(startEditorialChecksRun).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Run selected (2)' }));
    await waitFor(() => expect(startEditorialChecksRun).toHaveBeenCalledWith('example', { checkIds: ['dual', 'last'] }, { silent: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(cancelEditorialChecksRun).toHaveBeenCalledWith('example', { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(query).toHaveFocus();
    expect(nounSelection).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Select Final review/ })).toBeChecked();
  });

  it('drops a disabled check from both scopes and runs all enabled checks across the filter', async () => {
    const dual = { id: 'dual', label: 'Cross-scope', scopes: ['noun', 'issue'], enabled: true };
    const other = { id: 'other', label: 'Final review', scope: 'series', enabled: true };
    getEditorialChecks.mockResolvedValue({ checks: [dual, other] });
    patchEditorialCheck.mockResolvedValue({ ...dual, enabled: false });
    startEditorialChecksRun.mockResolvedValue({ started: true });
    renderPage('?series=example');
    fireEvent.click(await screen.findByRole('tab', { name: 'Catalog' }));
    const state = screen.getByLabelText('State');
    fireEvent.change(state, { target: { value: 'enabled' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Cross-scope.*Noun/ }));
    const toggle = screen.getByRole('switch', { name: 'Disable Cross-scope (Issue)' });
    toggle.focus();
    fireEvent.click(toggle);
    expect(state).toHaveFocus();
    await waitFor(() => expect(patchEditorialCheck).toHaveBeenCalledWith('dual', { enabled: false }, { silent: true }));
    expect(screen.queryByRole('button', { name: /Run selected/ })).toBeNull();
    fireEvent.change(state, { target: { value: 'disabled' } });
    const copies = screen.getAllByRole('checkbox', { name: /Select Cross-scope/ });
    expect(copies).toHaveLength(2);
    for (const copy of copies) {
      expect(copy).toBeDisabled();
      expect(copy).not.toBeChecked();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Run all enabled (1)' }));
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(startEditorialChecksRun).toHaveBeenCalledWith('example', {}, { silent: true });
  });

  it('keeps active editors and applies save results to the same check while filtered away', async () => {
    const check = {
      id: 'dual', label: 'Shared names', scopes: ['noun', 'issue'], enabled: true, severityDefault: 'low',
      config: { limit: 2 }, configFields: [{ type: 'number', key: 'limit', label: 'Count' }],
    };
    listPipelineSeries.mockResolvedValue([{ id: 'example', title: 'Example', editorialCheckConfig: { dual: { limit: 4 } } }]);
    getEditorialChecks.mockResolvedValue({ checks: [check] });
    const failedSave = Promise.withResolvers();
    updatePipelineSeries.mockReturnValue(failedSave.promise);
    patchEditorialCheck.mockResolvedValue({ ...check, severity: 'high', severityOverride: 'high' });
    renderPage('?series=example');
    fireEvent.click(await screen.findByRole('tab', { name: 'Catalog' }));
    fireEvent.click(screen.getByRole('button', { name: 'Details for Shared names (Issue)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Details for Shared names (Noun)' }));
    const issueRow = within(screen.getByRole('group', { name: 'Shared names (Issue)' }));
    fireEvent.change(issueRow.getByRole('combobox', { name: 'Severity for Shared names (Issue)' }), { target: { value: 'high' } });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Severity for Shared names (Noun)' })).toHaveValue('high'));
    const globalField = issueRow.getByRole('spinbutton', { name: 'Count for Shared names (Issue)' });
    fireEvent.change(globalField, { target: { value: '7' } });
    fireEvent.click(issueRow.getByRole('button', { name: /override for this series/i }));
    const seriesFieldName = 'Count for Shared names (Issue), this series';
    const seriesField = issueRow.getByRole('spinbutton', { name: seriesFieldName });
    expect(seriesField).toHaveValue(4);
    fireEvent.change(seriesField, { target: { value: '6' } });
    fireEvent.blur(seriesField);
    await waitFor(() => expect(updatePipelineSeries).toHaveBeenCalledWith('example', { editorialCheckConfig: { dual: { limit: 6 } } }, { silent: true }));
    const query = screen.getByRole('searchbox');
    fireEvent.change(query, { target: { value: 'unmatched' } });
    await act(async () => failedSave.reject(new Error('Could not save override')));
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(issueRow.getByRole('spinbutton', { name: seriesFieldName })).toHaveValue(4);
    expect(globalField).toBeVisible();
    expect(globalField).toHaveValue(7);
    expect(startEditorialChecksRun).not.toHaveBeenCalled();
  });

  it('opens a custom-check deep link in Catalog and retains its form draft through filtering', async () => {
    const check = { id: 'custom-example', label: 'Custom review', isCustom: true, scope: 'series', prompt: 'Review this.', enabled: true };
    getEditorialChecks.mockResolvedValue({ checks: [check] });
    renderPage('?custom=custom-example');
    expect(await screen.findByRole('tab', { name: 'Catalog' })).toHaveAttribute('aria-selected', 'true');
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue('Custom review');
    fireEvent.change(name, { target: { value: 'Edited name' } });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'unmatched' } });
    expect(name).toHaveValue('Edited name');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(startEditorialChecksRun).not.toHaveBeenCalled();
  });

  it('shows a retriable error when the series list fails to load', async () => {
    listPipelineSeries.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load series');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
