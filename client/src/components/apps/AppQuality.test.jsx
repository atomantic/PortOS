import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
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

// Category tiles are toggle buttons named by their label and score.
const tile = label => within(screen.getByRole('list', { name: 'Categories' })).getAllByRole('button').find(button => button.firstChild.textContent === label);
const findTile = async label => { await screen.findByRole('list', { name: 'Categories' }); return tile(label); };
const tileLabels = () => within(screen.getByRole('list', { name: 'Categories' })).getAllByRole('button').map(button => button.firstChild.textContent);

it('shows zero as a real score up front and keeps the scoring explanation in a tooltip', async () => {
  const app = { id: 'portos-default', quality: { score: 0, ratedCategories: 1, totalCategories: 25, applicableCategories: 18, categories: [
    { id: 'security', label: 'Security', score: 0, coverage: 'broad', confidence: 'high', summary: 'Critical failure', scannedFiles: 5, totalFiles: 5, worstSeverity: 10 },
    { id: 'ux', label: 'UX', score: 80, coverage: 'partial', stale: true, summary: 'Only one journey inspected' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByRole('heading', { name: 'Quality: 0/100' })).toBeInTheDocument();
  expect(screen.getByTitle('1 of 18 applicable categories contribute')).toHaveTextContent('1/18 rated');
  expect(screen.queryByText('No scan finding open')).not.toBeInTheDocument();
  fireEvent.click(tile('UX'));
  expect(screen.getByRole('region', { name: 'UX details' })).toHaveTextContent('Stale · partial');
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'How the quality score works' }));
  const tooltip = screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('A category shows the score of its worst recent scan that still has a finding open, or 100 when none has.');
  expect(tooltip).toHaveTextContent('Closing those findings in the tracker raises the score without a new scan.');
  expect(tooltip).toHaveTextContent('0–3 is 100 · 4 is 84 · 5 is 80 · 6 is 74 · 7 is 66 · 8 is 58 · 9–10 is 40');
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

it('shows an accessible reason tooltip beside Quality unavailable in compact mode', () => {
  render(<MemoryRouter><AppQuality app={{ id: 'other', quality: { unavailable: true } }} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Quality unavailable' })).toHaveAttribute('href', '/apps/other/quality');
  fireEvent.click(screen.getByRole('button', { name: 'Why quality is unavailable' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Quality scores could not be loaded from the server.');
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
  expect(tile('Security')).toHaveTextContent('60');
  fireEvent.click(tile('Security'));
  expect(screen.getByRole('region', { name: 'Security details' })).toHaveTextContent('60/100');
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
  fireEvent.click(tile('Security'));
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
  expect(screen.queryByRole('button', { name: 'Security actions' })).not.toBeInTheDocument();
  fireEvent.click(tile('Security'));
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('No material defects');
  fireEvent.click(screen.getByRole('button', { name: 'Security actions' }));
  expect(screen.getByRole('menuitem', { name: 'Runner settings' })).toHaveAttribute('href', '/cos/schedule?task=security');
  expect(screen.getByRole('menuitem', { name: 'View audit run' })).toHaveAttribute('href', '/cos/agents/run-1');
});

// Show the qualifying score provenance when a newer partial run differs from
// the newest qualifying score.
it('shows the newest qualifying score behind a partial run', async () => {
  const app = { id: 'example', quality: { score: 88, ratedCategories: 2, categories: [
    { id: 'security', label: 'Security', score: 88, runScore: 60, slice: 'server/services/auth', coverage: 'partial', confidence: 'high',
      summary: 'Partial follow-up scan.', scannedFiles: 12, totalFiles: 20, worstSeverity: 4, window: { runs: 1, worstSeverity: 1 } },
    { id: 'ux', label: 'UX', score: 80, runScore: 80, coverage: 'broad', confidence: 'high', window: { runs: 1, worstSeverity: 2 } },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  fireEvent.click(tile('Security'));
  const security = screen.getByRole('region', { name: 'Security details' });
  expect(security).toHaveTextContent('88/100');
  expect(security).not.toHaveTextContent(/1 run/);
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Latest slice: server/services/auth · rated 60/100');
  expect(screen.getByRole('tooltip')).toHaveTextContent('Qualifying score: 88/100 from newest qualifying run · worst severity: 1/10');
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  fireEvent.click(tile('UX'));
  expect(screen.getByRole('region', { name: 'UX details' })).not.toHaveTextContent(/run/);
  // Tapping the selected tile again returns the chart to the overall line.
  fireEvent.click(tile('UX'));
  expect(screen.queryByRole('region', { name: 'UX details' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Category')).toHaveValue('overall');
});

it.each([
  { coverage: 'partial', confidence: 'high', runScore: null },
  { coverage: 'partial', confidence: 'high', runScore: 80 },
  { coverage: 'broad', confidence: 'low', runScore: 80 },
  { coverage: 'broad', confidence: 'high', runScore: null },
  { coverage: 'broad', confidence: 'high', runScore: 70 },
])('explains score provenance with $coverage coverage, $confidence confidence, and latest score $runScore', async latest => {
  const app = { id: 'example', quality: { score: 80, ratedCategories: 1, categories: [
    { id: 'security', label: 'Security', score: 80, window: { runs: 1, worstSeverity: 2 }, ...latest },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  fireEvent.click(await findTile('Security'));
  fireEvent.click(screen.getByRole('button', { name: 'Security assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Qualifying score: 80/100 from newest qualifying run · worst severity: 2/10');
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
  fireEvent.click(await findTile('Design and usability'));
  const row = screen.getByRole('region', { name: 'Design and usability details' });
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
  expect(tileLabels()).toEqual(['Security', 'Tests', 'UX', 'Perf']);
  fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Sort by oldest run' }));
  expect(tileLabels()).toEqual(['Perf', 'Tests', 'UX', 'Security']);
  fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Sort by worst score' }));
  expect(tileLabels()).toEqual(['Security', 'Tests', 'UX', 'Perf']);
});

it('opens the run and schedule forms in a deep-linked drawer while preserving URL filters', async () => {
  const app = { id: 'example', quality: { categories: [
    { id: 'security', label: 'Security', score: null, coverage: 'unavailable' },
    { id: 'ux', label: 'UX', score: null, coverage: 'unavailable' },
  ] } };
  render(<MemoryRouter initialEntries={['/apps/example/quality?period=30']}><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  fireEvent.click(tile('Security'));
  const link = screen.getByRole('link', { name: 'Run Security check' });
  expect(link).toHaveAttribute('href', '/apps/example/quality?period=30&qualityCategory=security&qualityPanel=run&qualityCheck=security');
  fireEvent.click(link);
  expect(within(screen.getByRole('dialog', { name: 'Run quality checks' })).getByText('Runner')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByText('Runner')).not.toBeInTheDocument();
  // The header's Run drops the row preselection so it opens on the default set.
  expect(screen.getByRole('link', { name: 'Run checks' })).toHaveAttribute('href', '/apps/example/quality?period=30&qualityCategory=security&qualityPanel=run');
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

  it('keeps quality measurements available but blocks publishing during upstream contributions', async () => {
    render(<MemoryRouter><AppQuality app={{ ...publishingApp, contributionMode: 'upstream' }} detail /></MemoryRouter>);
    await screen.findByText(/No scored assessments/);
    expect(screen.getByText(/Snapshot publication is disabled during upstream contribution/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More quality actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Publish snapshot now' })).not.toBeInTheDocument();
    expect(publishAppQualitySnapshot).not.toHaveBeenCalled();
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
  await findTile('Security');
  expect(tileLabels()).toEqual(['Security', 'Privacy', 'Accessibility']);
  fireEvent.click(tile('Accessibility'));
  expect(screen.getByRole('region', { name: 'Accessibility details' })).toHaveTextContent('Not applicable · no user interface found in this repository');
});

it('says what became of the findings behind each score, and flags only a category with one open', async () => {
  const rated = (id, label, score, findings, runScore = score) => ({ id, label, score, runScore, coverage: 'broad', confidence: 'high',
    window: { runs: 1, score: runScore, worstSeverity: 6 }, ...(findings && { findings }) });
  const app = { id: 'example', quality: { score: 90, categories: [
    rated('ux', 'UX', 100),
    { id: 'privacy', label: 'Privacy', score: 100, coverage: 'partial', window: { runs: 0 } },
    rated('security', 'Security', 74, { status: 'open', open: 2 }),
    rated('performance', 'Performance', 100, { status: 'fixed', fixedAt: '2026-09-10T12:00:00Z' }, 74),
    rated('accessibility', 'Accessibility', 80, { status: 'unknown' }),
    rated('api-contract', 'API contract', 84, { status: 'untracked' }),
  ] } };
  const { rerender } = render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(screen.getByText('2 findings open')).toBeInTheDocument();
  expect(screen.queryByText('No scan finding open')).not.toBeInTheDocument();
  expect(tile('UX')).toHaveAttribute('title', 'No scan finding open');
  expect(tile('Privacy')).not.toHaveAttribute('title');
  expect(tile('Security')).toHaveAttribute('title', '2 findings open');
  expect(tile('Accessibility')).toHaveAttribute('title', 'Could not check the tracker');
  expect(tile('API contract')).toHaveAttribute('title', 'No issue filed for this result');
  expect(tile('Performance').className).not.toContain('bg-port-warning/10');
  expect(tile('Security').className).toContain('bg-port-warning/10');
  fireEvent.click(tile('Performance'));
  const details = screen.getByRole('region', { name: 'Performance details' });
  // Closed covers an issue closed as not planned, which nobody fixed.
  expect(details).toHaveTextContent(/100\/100\s*Findings closed Sep 10/);
  fireEvent.click(within(details).getByRole('button', { name: 'Performance assessment details' }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Qualifying score: 74/100 from newest qualifying run · worst severity: 6/10');

  const only = (categories, tracker) => rerender(<MemoryRouter><AppQuality app={{ id: 'example', quality: { score: 100, categories, tracker } }} detail /></MemoryRouter>);
  const unrated = { id: 'copy', label: 'Copy', score: null, coverage: 'unavailable' };
  only([rated('ux', 'UX', 100), { ...unrated, applicable: false, inapplicableReason: 'no text' }]);
  expect(screen.getByText('No scan finding open')).toBeInTheDocument();
  // One clean category says nothing about the ones that no scan rated, or about findings nobody could check.
  only([rated('ux', 'UX', 100), unrated]);
  expect(screen.queryByText('No scan finding open')).not.toBeInTheDocument();
  only([rated('ux', 'UX', 100, { status: 'unknown' })], { readAt: null, failedAt: null, refreshing: true });
  expect(screen.queryByText('No scan finding open')).not.toBeInTheDocument();
  expect(tile('UX')).toHaveAttribute('title', 'Checking the tracker');
});

it('names the scan that holds a score down, how old the tracker read is, and when the last check failed', async () => {
  const held = { id: 'security', label: 'Security', score: 58, runScore: 100, coverage: 'broad', confidence: 'high',
    window: { runs: 1, score: 100, worstSeverity: 0, assessedAt: '2026-09-10T12:00:00Z' }, findings: { status: 'open', open: 3, scannedAt: '2026-09-04T12:00:00Z' } };
  const app = tracker => ({ id: 'example', quality: { score: 58, categories: [held], tracker } });
  const { rerender } = render(<MemoryRouter><AppQuality app={app({ readAt: '2026-09-11T12:00:00Z', failedAt: '2026-10-02T12:00:00Z', refreshing: false })} detail /></MemoryRouter>);
  await screen.findByText(/No scored assessments/);
  expect(tile('Security')).toHaveAttribute('title', '3 findings open from the Sep 4, 2026 scan');
  expect(screen.getByText(/^Tracker read Sep 11, 2026.*, last check failed Oct 2, 2026/)).toBeInTheDocument();
  rerender(<MemoryRouter><AppQuality app={app({ readAt: '2026-09-11T12:00:00Z', failedAt: null, refreshing: false })} detail /></MemoryRouter>);
  expect(screen.getByText(/^Tracker read Sep 11, 2026/)).not.toHaveTextContent('failed');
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

it('renders a visible alert with inline Retry when quality is unavailable', async () => {
  const onRefresh = vi.fn();
  render(<MemoryRouter><AppQuality app={{ id: 'example', quality: { unavailable: true, categories: [] } }} detail onRefresh={onRefresh} /></MemoryRouter>);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(/unavailable/i);
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(onRefresh).toHaveBeenCalledTimes(1);
});

it('uses wrap-safe status header, narrow-viewport category grid, and coarse-pointer tile targets', async () => {
  const app = { id: 'example', quality: { score: 80, categories: [
    { id: 'security', label: 'Security', score: 80, coverage: 'broad', confidence: 'high' },
  ] } };
  render(<MemoryRouter><AppQuality app={app} detail /></MemoryRouter>);
  const statusRegion = await screen.findByRole('region', { name: 'Quality status' });
  expect(statusRegion.firstElementChild).toHaveClass('flex-wrap');
  const categoryList = screen.getByRole('list', { name: 'Categories' });
  expect(categoryList).toHaveClass('grid-cols-1', 'min-[380px]:grid-cols-2');
  expect(tile('Security')).toHaveClass('pointer-coarse:min-h-11');
});
