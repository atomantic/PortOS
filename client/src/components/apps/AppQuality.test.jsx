import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, it, expect, vi } from 'vitest';
import AppQuality from './AppQuality';
vi.mock('./AppQualityRunner', () => ({ default: ({ children }) => children(<div>Runner</div>) }));
// The schedule form owns its own async load and is covered by its own suite.
vi.mock('./AppQualityScheduleForm', () => ({ default: () => <div>Schedule form</div> }));
// The lane-health table owns its own read and is covered by its own suite.
vi.mock('./AppLaneHealth', () => ({ default: () => <div>Lane health table</div> }));
vi.mock('../../services/apiApps', () => ({
  getAppQualityHistory: vi.fn().mockResolvedValue({ points: [], totalCategories: 25 }),
  publishAppQualitySnapshot: vi.fn(),
}));
vi.mock('../ui/Toast');

import { publishAppQualitySnapshot } from '../../services/apiApps';
import toast from '../ui/Toast';

it('shows zero as a real score up front and keeps the scoring explanation in a tooltip', async () => {
  const app = { id: 'portos-default', quality: { score: 0, ratedCategories: 1, totalCategories: 25, applicableCategories: 18, categories: [
    { id: 'security', label: 'Security', score: 0, coverage: 'broad', confidence: 'high', summary: 'Critical failure', scannedFiles: 5, totalFiles: 5, worstSeverity: 10 },
    { id: 'ux', label: 'UX', score: 80, coverage: 'partial', stale: true, summary: 'Only one journey inspected' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByRole('heading', { name: 'Quality: 0/100' })).toBeInTheDocument();
  expect(screen.getAllByText('Stale · partial')).not.toHaveLength(0);
  expect(screen.getByText(/1\/18 applicable categories contribute/)).toBeInTheDocument();
  expect(screen.queryByText(/Equal-weight mean of the category scores/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'How the quality score works' }));
  const tooltip = screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent(/Equal-weight mean of the category scores/);
  expect(tooltip).toHaveTextContent(/newest qualifying run from the last 30 days rather than a rolling average/);
  expect(tooltip).toHaveTextContent('96–100 Exceptional quality demonstrated by inspection (optional) · 90–95 High quality, with no verified material defects · 85–89 Healthy, with minor localized polish only · 75–84 Mostly healthy, with localized moderate defects in secondary paths · 60–74 Material defects contained within a feature area · 40–59 Systemic or recurring defects across core workflows · 0–39 Severe core workflow breakage, data loss, or verified reachable exploits');
  expect(tooltip).toHaveTextContent('A clean slice with zero material findings scores 90–95');
  expect(tooltip).toHaveTextContent('to chase 100 are unnecessary');
  // Metrics-only visitors never see the run or schedule forms until they ask.
  expect(screen.queryByText('Runner')).not.toBeInTheDocument();
  expect(screen.queryByText('Schedule form')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
  expect(screen.getByRole('menuitem', { name: 'Scheduled audit runners' })).toHaveAttribute('href', '/cos/schedule');
});

it('links an unassessed tile to its app quality tab without inventing a score', () => {
  render(<MemoryRouter><AppQuality app={{ id: 'other' }} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Quality: not assessed' })).toHaveAttribute('href', '/apps/other/quality');
});

it('explains why completed maintenance can still have no saved assessment', async () => {
  render(<MemoryRouter><AppQuality app={{ id: 'example', quality: { score: null, categories: [] } }} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByText(/No audit assessment saved yet/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'How the quality score works' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent(/Earlier runs are not scored retroactively/);
});

it('distinguishes saved but excluded evidence from an app that was never assessed', async () => {
  const app = { id: 'example', quality: { score: null, ratedCategories: 0, totalCategories: 25, categories: [
    { id: 'security', label: 'Security', score: 60, coverage: 'partial', confidence: 'high', assessedAt: '2026-09-10T00:00:00Z' },
  ] } };
  const { rerender } = render(<MemoryRouter><AppQuality app={app} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Quality: no qualifying score' })).toBeInTheDocument();
  rerender(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByText(/Saved assessments do not qualify/)).toBeInTheDocument();
  expect(screen.getByText('60/100')).toBeInTheDocument();
});

it('identifies federated evidence and incomplete scores without linking to a local audit run', async () => {
  const app = { id: 'portos-default', quality: { score: 80, federation: { available: 1, unavailable: 1,
    unavailablePeers: [{ id: 'peer-b', name: 'Studio', reason: 'unreachable' }] }, categories: [
    { id: 'security', label: 'Security', score: 80, coverage: 'broad', sourcePeerId: 'peer-a', agentId: 'remote-run' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByText(/1 peer did not contribute; the score may be incomplete/)).toBeInTheDocument();
  const peerLink = screen.getByRole('link', { name: 'Studio' });
  expect(peerLink).toHaveAttribute('href', '/instances?peer=peer-b');
  expect(peerLink.closest('li')).toHaveTextContent(/offline or unreachable/);
  fireEvent.click(screen.getByRole('button', { name: 'Security actions' }));
  expect(screen.getByRole('menuitem', { name: 'View instances' })).toHaveAttribute('href', '/instances?peer=peer-a');
  expect(screen.queryByRole('menuitem', { name: 'View audit run' })).not.toBeInTheDocument();
});

it('keeps secondary category actions in a row menu beside the run shortcut', async () => {
  const app = { id: 'example', quality: { categories: [
    { id: 'security', label: 'Security', score: 80, coverage: 'broad', confidence: 'high', agentId: 'run-1', summary: 'No material defects' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.queryByText('No material defects')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('No material defects');
  fireEvent.click(screen.getByRole('button', { name: 'Security actions' }));
  expect(screen.getByRole('menuitem', { name: 'Runner settings' })).toHaveAttribute('href', '/cos/schedule?task=security');
  expect(screen.getByRole('menuitem', { name: 'View audit run' })).toHaveAttribute('href', '/cos/agents/run-1');
});

// Show the qualifying score provenance when a newer partial run differs from
// the newest qualifying score, and retain multi-run formatting for older peers.
it('shows the newest qualifying score behind a partial run and keeps multi-run display for legacy peers', async () => {
  const app = { id: 'example', quality: { score: 88, ratedCategories: 2, categories: [
    { id: 'security', label: 'Security', score: 88, runScore: 60, slice: 'server/services/auth', coverage: 'partial', confidence: 'high',
      summary: 'Partial follow-up scan.', scannedFiles: 12, totalFiles: 20, worstSeverity: 4, window: { runs: 1, worstSeverity: 1 } },
    { id: 'privacy', label: 'Privacy', score: 48, runScore: 60, slice: 'server/services/dbAdmin.js', coverage: 'partial', confidence: 'high',
      summary: 'Legacy rolling peer.', scannedFiles: 12, totalFiles: 12, worstSeverity: 4, window: { runs: 3, worstSeverity: 7 } },
    { id: 'ux', label: 'UX', score: 80, coverage: 'broad', confidence: 'high', window: { runs: 1, worstSeverity: 2 } },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  const security = screen.getByRole('row', { name: /Security/ });
  expect(security).toHaveTextContent('88/100');
  expect(security).not.toHaveTextContent(/1 run/);
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Latest slice: server/services/auth · rated 60/100');
  expect(screen.getByRole('tooltip')).toHaveTextContent('Qualifying score: 88/100 from newest qualifying run · worst severity: 1/10');
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  const privacy = screen.getByRole('row', { name: /Privacy/ });
  expect(privacy).toHaveTextContent('partial · high · 3 runs');
  fireEvent.click(screen.getByRole('button', { name: 'Privacy assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Score: mean of the last 3 qualifying runs · worst severity in window: 7/10');
  expect(screen.getByRole('row', { name: /UX/ })).not.toHaveTextContent(/run/);
});

it('lists the measured legacy series inside a consolidated domain row', async () => {
  const app = { id: 'example', quality: { score: 72, ratedCategories: 1, categories: [
    { id: 'design-usability', label: 'Design and usability', score: 72, coverage: 'broad', confidence: 'high', members: [
      { id: 'design-usability', label: 'Combined audit', score: 72, assessedAt: '2026-09-10T10:00:00Z', stale: false },
      { id: 'ux', label: 'UX', score: 74, assessedAt: '2026-08-01T10:00:00Z', stale: true },
      { id: 'mobile-responsive', label: 'Mobile responsive', score: null, assessedAt: null, stale: false },
    ] },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const row = await screen.findByRole('row', { name: /Design and usability/ });
  expect(row).toHaveTextContent('Includes Combined audit 72 · UX 74 (stale)');
  expect(row).not.toHaveTextContent('Mobile responsive');
});

it('sorts the category breakdown by worst score or oldest last run', async () => {
  const app = { id: 'example', quality: { categories: [
    { id: 'ux', label: 'UX', score: 80, coverage: 'broad', assessedAt: '2026-09-12T00:00:00Z' },
    { id: 'security', label: 'Security', score: 20, coverage: 'broad', assessedAt: '2026-09-13T00:00:00Z' },
    { id: 'perf', label: 'Perf', score: null, coverage: 'unavailable' },
    { id: 'tests', label: 'Tests', score: 60, coverage: 'broad', assessedAt: '2026-09-10T00:00:00Z' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  const sortBy = screen.getByRole('combobox', { name: 'Sort by' });
  expect(sortBy).toHaveValue('score');
  let rowLabels = screen.getAllByRole('row').slice(1).map(row => within(row).queryByRole('rowheader')?.textContent);
  expect(rowLabels.filter(Boolean)).toEqual(['Security', 'Tests', 'UX', 'Perf']);

  fireEvent.change(sortBy, { target: { value: 'oldest-run' } });
  rowLabels = screen.getAllByRole('row').slice(1).map(row => within(row).queryByRole('rowheader')?.textContent);
  expect(rowLabels.filter(Boolean)).toEqual(['Perf', 'Tests', 'UX', 'Security']);
});

it('opens the run and schedule forms in a deep-linked drawer while preserving URL filters', async () => {
  const app = { id: 'example', quality: { categories: [
    { id: 'security', label: 'Security', score: null, coverage: 'unavailable' },
    { id: 'ux', label: 'UX', score: null, coverage: 'unavailable' },
  ] } };
  render(<MemoryRouter initialEntries={['/apps/example/quality?period=30']}><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  const link = screen.getByRole('link', { name: 'Run Security check' });
  expect(link).toHaveAttribute('href', '/apps/example/quality?period=30&qualityPanel=run&qualityCheck=security');
  fireEvent.click(link);
  expect(within(screen.getByRole('dialog', { name: 'Run quality checks' })).getByText('Runner')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByText('Runner')).not.toBeInTheDocument();
  // The header's Run drops the row preselection so it opens on the default set.
  expect(screen.getByRole('link', { name: 'Run checks' })).toHaveAttribute('href', '/apps/example/quality?period=30&qualityPanel=run');
  fireEvent.click(screen.getByRole('link', { name: 'Schedule' }));
  expect(within(screen.getByRole('dialog', { name: 'Weekly quality schedule' })).getByText('Schedule form')).toBeInTheDocument();
});

describe('AppQuality snapshot publishing', () => {
  const publishingApp = { id: 'example', publishQualitySnapshot: true, quality: { score: 80, categories: [] } };

  it('offers the publish action only for an app that opted in', async () => {
    const { rerender } = render(<MemoryRouter><AppQuality app={{ ...publishingApp, publishQualitySnapshot: false }} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);
    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Publish snapshot now' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));

    rerender(<MemoryRouter><AppQuality app={publishingApp} detail /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    expect(screen.getByRole('menuitem', { name: 'Publish snapshot now' })).toBeInTheDocument();
  });

  const publish = async result => {
    publishAppQualitySnapshot.mockResolvedValue({ success: true, path: '.quality.json', ...result });
    render(<MemoryRouter><AppQuality app={publishingApp} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);
    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Publish snapshot now' }));
    await waitFor(() => expect(publishAppQualitySnapshot).toHaveBeenCalledWith('example'));
  };
  const prUrl = 'https://github.com/example/app/pull/42';

  it.each([
    [{ merged: true, queuedMerge: false }, 'Quality snapshot pull request merged'],
    [{ merged: false, queuedMerge: true }, 'Quality snapshot pull request opened; queued to merge when checks pass'],
    [{ merged: false, queuedMerge: false }, 'Quality snapshot pull request opened; review or merge manually'],
  ])('reports the actual outcome of the snapshot pull request %j', async (outcome, message) => {
    await publish({ published: true, hash: 'abc1234def', prUrl, ...outcome });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(message));
  });

  it.each([
    ['publish-pr-unreadable', /state of the quality snapshot pull request/],
    ['ownership-unreadable', /who owns the quality snapshot branch/],
    ['publish-branch-unreadable', /Could not read the quality snapshot branch/],
    ['non-snapshot-changes', /changes beyond the snapshot file/],
  ])('explains the deferred publication reason %s', async (reason, text) => {
    await publish({ published: false, deferredPublication: true, reason });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(text)));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('falls back to an owner message for any other deferred reason', async () => {
    await publish({ published: false, deferredPublication: true, reason: 'branch-owned-by-agent' });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Quality snapshot publication deferred while another task owns the publish branch'));
  });

  it('explains a refusal instead of claiming a commit that never happened', async () => {
    publishAppQualitySnapshot.mockResolvedValue({ success: true, published: false, reason: 'no-changes', path: '.quality.json' });
    render(<MemoryRouter><AppQuality app={publishingApp} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);

    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Publish snapshot now' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith('Snapshot already up to date in .quality.json'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('says an unsupported snapshot file was left in place', async () => {
    publishAppQualitySnapshot.mockResolvedValue({ success: true, published: false, reason: 'unsupported-format', path: '.quality.json' });
    render(<MemoryRouter><AppQuality app={publishingApp} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);

    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Publish snapshot now' }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'The committed quality file is in an unsupported format. Publish left it in place.'));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

it('lists categories that cannot apply last, with their reason instead of evidence', async () => {
  const app = { id: 'example', quality: { score: 70, ratedCategories: 1, totalCategories: 3, applicableCategories: 2, categories: [
    { id: 'accessibility', label: 'Accessibility', score: null, coverage: 'unavailable', applicable: false, inapplicableReason: 'no user interface found in this repository' },
    { id: 'security', label: 'Security', score: 70, coverage: 'broad', confidence: 'high', applicable: true },
    { id: 'privacy', label: 'Privacy', score: null, coverage: 'unavailable', applicable: true },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const table = await screen.findByRole('table');
  const rows = within(table).getAllByRole('row').slice(1).map(row => within(row).getByRole('rowheader').textContent);
  expect(rows).toEqual(['Security', 'Privacy', 'Accessibility']);
  expect(within(table).getAllByText(/Not applicable · no user interface found in this repository/)).not.toHaveLength(0);
});

it('uses responsive classes for mobile cards and desktop table layout', async () => {
  const app = { id: 'example', quality: { score: 70, categories: [
    { id: 'security', label: 'Security', score: 70, coverage: 'broad', confidence: 'high' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const table = await screen.findByRole('table');
  expect(table).toHaveClass('block', 'sm:table');
  const thead = table.querySelector('thead');
  expect(thead).toHaveClass('hidden', 'sm:table-header-group');
  const tbody = table.querySelector('tbody');
  expect(tbody).toHaveClass('block', 'sm:table-row-group');
  const row = within(tbody).getByRole('row');
  expect(row).toHaveClass('grid', 'grid-cols-[1fr_auto]', 'sm:table-row');
});

it('never flags healthy categories as below the composite and shows the target-met pill', async () => {
  const app = { id: 'example', quality: { score: 93, categories: [
    { id: 'ux', label: 'UX', score: 85, coverage: 'broad', confidence: 'high' },
    { id: 'privacy', label: 'Privacy', score: 95, coverage: 'partial', window: { runs: 0 } },
    { id: 'security', label: 'Security', score: 84, coverage: 'broad', confidence: 'high' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByText('Target met (85+)')).toBeInTheDocument();
  const rowFor = name => screen.getAllByRole('row').find(row => within(row).queryByRole('rowheader')?.textContent === name);
  expect(within(rowFor('UX')).getByText('Target met')).toBeInTheDocument();
  expect(within(rowFor('Privacy')).queryByText('Target met')).not.toBeInTheDocument();
  expect(within(rowFor('Security')).queryByText('Target met')).not.toBeInTheDocument();
  expect(rowFor('UX').className).not.toContain('bg-port-warning/10');
  expect(rowFor('Security').className).toContain('bg-port-warning/10');
});

it('omits the target-met pill below the healthy threshold', async () => {
  render(<MemoryRouter><AppQuality app={{ id: 'example', quality: { score: 70, categories: [] } }} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.queryByText('Target met (85+)')).not.toBeInTheDocument();
});

describe('AppQuality audit scope summary', () => {
  const featurePriorities = [
    { id: 'a', label: 'Checkout', paths: ['src/checkout/**'], priority: 'P0' },
    { id: 'b', label: 'Legacy importer', paths: ['legacy/**', 'scripts/import-*.js'], priority: 'P3' },
    { id: 'c', label: 'Core', paths: ['src/core/**'], priority: 'P1' },
  ];

  it('shows counts per tier and the paths on expand, only for an app with entries', async () => {
    const { rerender } = render(<MemoryRouter><AppQuality app={{ id: 'example', quality: { score: 80, categories: [] } }} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);
    expect(screen.queryByText('Audit scope')).not.toBeInTheDocument();

    rerender(<MemoryRouter><AppQuality app={{ id: 'example', featurePriorities, quality: { score: 80, categories: [] } }} detail /></MemoryRouter>);
    const summary = screen.getByText('Audit scope');
    expect(summary).toHaveTextContent('P0 1 · P3 1');
    fireEvent.click(summary);
    expect(screen.getByText('legacy/**, scripts/import-*.js')).toBeInTheDocument();
    expect(screen.queryByText('src/core/**')).not.toBeInTheDocument();
  });
});
