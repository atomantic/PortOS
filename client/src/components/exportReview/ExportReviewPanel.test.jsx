import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiExportReview.js', () => ({
  startExportReview: vi.fn(),
  listExportReviews: vi.fn(),
  getExportReview: vi.fn(),
  recordExportVerdict: vi.fn(),
  setExportItemTiming: vi.fn(),
  addExportReviewItem: vi.fn(),
  getExportReviewContactSheet: vi.fn(),
  scanExportMotion: vi.fn(),
  getExportMotionFrames: vi.fn(),
}));

const copy = vi.hoisted(() => vi.fn());
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: copy }));
const api = await import('../../services/apiExportReview.js');
const { default: ExportReviewPanel } = await import('./ExportReviewPanel.jsx');

const REVISION = 'a'.repeat(64);
const links = { shot: '/film/work-1/shot/s1', take: '/media/history?preview=video%3Atake-1', edit: '/media/timeline/tl-1' };
const summaryOf = (items) => {
  const observed = items.filter((item) => item.verdict?.value === 'observed').length;
  const unresolved = items.filter((item) => item.verdict?.value !== 'observed').map((item) => item.id);
  return { total: items.length, observed, missing: items.filter((item) => item.verdict?.value === 'missing').length, unverified: items.filter((item) => !item.verdict || item.verdict.value === 'unverified').length, unresolved, partial: observed > 0 && unresolved.length > 0 };
};
const reviewOf = (items, over = {}) => ({
  id: 'review-1', historyId: 'export-1', filename: 'export.mp4', mediaRevision: REVISION, durationSec: 7.5, hasAudio: true,
  subject: { kind: 'film', workId: 'work-1', label: 'Example film' }, editMap: { version: 1, segments: [] }, state: 'current', intentChanged: false,
  videoUrl: '/data/videos/export.mp4', items, summary: summaryOf(items),
  handoff: { items: items.filter((item) => item.verdict?.value !== 'observed').map((item) => ({ itemId: item.id, label: item.label, reason: 'not yet assessed', links: item.links ?? {} })), text: 'Open items' },
  createdAt: '2026-01-02T00:00:00.000Z', ...over,
});
const action = { id: 'action:s2', kind: 'action', label: 'Ben takes the key', shotId: 's2', links, mapping: { status: 'mapped', ranges: [{ startSec: 2, endSec: 3 }] }, window: { startSec: 1.5, endSec: 3.5, cutBeforeSec: 2, cutAfterSec: 3 }, verdict: null, evidence: [] };
const trimmed = { id: 'action:s1', kind: 'action', label: 'Ada hands the key', shotId: 's1', links, mapping: { status: 'trimmed-out', ranges: [] }, verdict: null, evidence: [{ kind: 'measurement', note: 'The edit plays other seconds of this take; this event is not in the export.' }] };
const cue = { id: 'cue:s3:line-0', kind: 'cue', label: 'ADA: Any time.', shotId: 's3', links, mapping: { status: 'partial', ranges: [{ startSec: 5, endSec: 6 }] }, window: { startSec: 4.5, endSec: 6.5, cutBeforeSec: 5, cutAfterSec: 7.5 }, verdict: null, evidence: [{ kind: 'measurement', note: 'Audio peaks at -91.0 dB here (quiet).', startSec: 5, endSec: 6, metric: { audio: 'quiet' } }] };

const renderPanel = () => render(<MemoryRouter><ExportReviewPanel open onClose={() => {}} historyId="export-1" title="Example film" /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  api.listExportReviews.mockResolvedValue([]);
});
afterEach(cleanup);

it('shows each event at the intervals the API resolved, keeps measurements apart, and records against the same revision', async () => {
  const review = reviewOf([action, cue, trimmed]);
  api.startExportReview.mockResolvedValue(review);
  const observed = { ...action, verdict: { value: 'observed', startSec: 2, endSec: 3, evidenceKind: 'visual', observation: 'Ben takes the key' } };
  api.recordExportVerdict.mockResolvedValue({ item: observed, review: reviewOf([observed, cue, trimmed]) });
  renderPanel();

  await screen.findByText(/revision aaaaaaaaaaaa/);
  expect(api.startExportReview).toHaveBeenCalledWith('export-1', { silent: true });
  expect(document.querySelector('[data-item-id="action:s2"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Show expected checklist/ }));
  const actionRow = document.querySelector('[data-item-id="action:s2"]');
  expect(actionRow).toHaveTextContent('Plays once · 2.00 s–3.00 s · cuts at 2.00 s and 3.00 s');
  expect(document.querySelector('[data-item-id="cue:s3:line-0"]')).toHaveTextContent('Measured 5.00 s–6.00 s: Audio peaks at -91.0 dB here (quiet).');
  // The trimmed-out action asks for timing before any verdict can pass it.
  const trimmedRow = document.querySelector('[data-item-id="action:s1"]');
  expect(trimmedRow).toHaveTextContent('Trimmed out of the export');
  expect(within(trimmedRow).getByRole('form', { name: 'Set timing for Ada hands the key' })).toBeInTheDocument();

  const verdictForm = within(actionRow).getByRole('form', { name: 'Verdict for Ben takes the key' });
  fireEvent.change(within(verdictForm).getByPlaceholderText('What you saw or heard'), { target: { value: 'Ben takes the key' } });
  fireEvent.click(within(verdictForm).getByRole('button', { name: 'Record' }));
  await waitFor(() => expect(api.recordExportVerdict).toHaveBeenCalledWith('review-1', 'action:s2', {
    mediaRevision: REVISION, verdict: 'observed', evidenceKind: 'visual', observation: 'Ben takes the key', deliberate: false, startSec: 2, endSec: 3,
  }, { silent: true }));
  expect(await screen.findByText('Partial review')).toBeInTheDocument();
  // The handoff keeps the open items with their shot, take and edit links.
  const disclosure = screen.getByText('Full review handoff (2 remaining checks)').closest('details');
  disclosure.open = true;
  const handoff = screen.getByRole('region', { name: 'Correction handoff' });
  expect(within(handoff).getAllByRole('link', { name: 'take' })[0]).toHaveAttribute('href', links.take);
});

it('keeps a replaced export read-only and lists the earlier reviews', async () => {
  const old = reviewOf([action], { state: 'replaced' });
  api.startExportReview.mockResolvedValue(old);
  api.listExportReviews.mockResolvedValue([reviewOf([action], { id: 'review-2', createdAt: '2026-01-03T00:00:00.000Z' }), old]);
  renderPanel();
  expect(await screen.findByText(/was replaced after the review started/)).toBeInTheDocument();
  expect(screen.queryByRole('form', { name: /Verdict for/ })).not.toBeInTheDocument();
  expect(await screen.findByRole('region', { name: 'Earlier reviews' })).toHaveTextContent('replaced · 0 of 1 observed (shown)');
});

it('names an export it cannot play and offers a retry', async () => {
  api.startExportReview.mockRejectedValueOnce(Object.assign(new Error('The exported file is missing, so it cannot be played or reviewed.'), { status: 409 }));
  api.startExportReview.mockResolvedValueOnce(reviewOf([action]));
  renderPanel();
  expect(await screen.findByRole('alert')).toHaveTextContent('The exported file is missing');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/revision aaaaaaaaaaaa/)).toBeInTheDocument();
});

const motion = {
  id: 'motion:repeat:1500', kind: 'motion', label: 'A frame repeats during movement, with a jump', shotId: 's1', links, motion: { kind: 'repeat', frames: [] },
  mapping: { status: 'measured', ranges: [{ startSec: 1.5, endSec: 1.542 }] }, window: { startSec: 1, endSec: 2.042, cutBeforeSec: 0, cutAfterSec: 2 }, verdict: null,
  evidence: [{ kind: 'measurement', note: 'It can be deliberate: watch it before judging.', startSec: 1.5, endSec: 1.542 }],
};

it('scans motion on request, shows partial coverage and inspects the frames around a candidate', async () => {
  api.startExportReview.mockResolvedValue(reviewOf([action]));
  api.scanExportMotion.mockResolvedValueOnce({ review: reviewOf([motion, action], { motionScan: { status: 'partial', reason: 'scan-limit', covered: [{ startSec: 0, endSec: 5 }] } }) });
  api.scanExportMotion.mockResolvedValueOnce({ review: reviewOf([motion, action], { motionScan: { status: 'complete', reason: null, covered: [{ startSec: 0, endSec: 7.5 }] } }) });
  api.getExportMotionFrames.mockResolvedValue({ status: 'ready', frames: [
    { role: 'before', atSec: 1.458, url: '/f1.jpg' }, { role: 'during', atSec: 1.5, url: '/f2.jpg' }, { role: 'after', atSec: 1.542, url: '/f3.jpg' },
  ] });
  renderPanel();
  expect(await screen.findByText('Not scanned for brief frame repeats or stray frames.')).toBeInTheDocument();
  expect(api.scanExportMotion).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Scan motion' }));
  expect(await screen.findByText(/only partly scanned \(0\.00–5\.00 s of 7\.50 s\): 1 motion candidate flagged there/)).toBeInTheDocument();
  expect(api.scanExportMotion).toHaveBeenCalledWith('review-1', { mediaRevision: REVISION }, { silent: true });

  const row = document.querySelector('[data-item-id="motion:repeat:1500"]');
  expect(row).toHaveTextContent('Motion · s1: A frame repeats during movement, with a jump');
  expect(row).toHaveTextContent('Found by the motion scan · 1.500 s–1.542 s');
  expect(within(row).getByRole('link', { name: 'Shot' })).toHaveAttribute('href', links.shot);
  row.querySelector('details').open = true;
  expect(within(row).getByRole('option', { name: 'Needs a fix' })).toHaveValue('missing');
  expect(row).toHaveTextContent('Not checked');
  fireEvent.click(within(row).getByRole('button', { name: 'Show frames' }));
  expect(await within(row).findByRole('img', { name: 'Before, 1.458 s' })).toHaveAttribute('src', '/f1.jpg');
  expect(within(row).getByRole('img', { name: 'During, 1.500 s' })).toBeInTheDocument();
  expect(within(row).getByRole('img', { name: 'After, 1.542 s' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Scan the rest' }));
  expect(await screen.findByText('Motion scanned for all 7.50 s: 1 motion candidate flagged.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Scan/ })).not.toBeInTheDocument();
});

it('never shows an unavailable or refused motion scan as clean', async () => {
  api.startExportReview.mockResolvedValue(reviewOf([action]));
  api.scanExportMotion.mockResolvedValueOnce({ review: reviewOf([action], { motionScan: { status: 'unavailable', reason: 'ffmpeg-missing', covered: [] } }) });
  api.scanExportMotion.mockRejectedValueOnce(new Error('The export was replaced after this review started.'));
  renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Scan motion' }));
  expect(await screen.findByText(/Motion scan unavailable: nothing was checked\. ffmpeg was not found/)).toBeInTheDocument();
  expect(screen.queryByText(/nothing flagged/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Scan motion' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The export was replaced');
});

it('prioritizes six flagged motion candidates, one confirmed correction and notes over a long unchecked script', async () => {
  const expected = Array.from({ length: 96 }, (_, i) => ({ ...action, id: `script:${i}`, label: `Expected action ${i}` }));
  const candidates = Array.from({ length: 6 }, (_, i) => ({ ...motion, id: `motion:${i}`, label: `Flagged movement ${i}` }));
  const confirmed = { ...trimmed, id: 'confirmed', label: 'Confirmed missing moment',
    verdict: { value: 'missing', startSec: 3, endSec: 4, evidenceKind: 'visual', observation: 'Expected prop is absent' } };
  const note = { ...cue, id: 'note', added: true, label: 'Check sound at this cut' };
  const review = reviewOf([...expected, ...candidates, confirmed, note]);
  review.handoff.items.find(entry => entry.itemId === 'confirmed').reason = 'missing: Expected prop is absent';
  api.startExportReview.mockResolvedValue(review);
  renderPanel();

  const priority = await screen.findByRole('region', { name: 'Review candidates and notes' });
  expect(within(priority).getByRole('heading', { name: 'Review candidates and notes (8)' })).toBeInTheDocument();
  expect(within(priority).getByRole('link', { name: 'Open source Film' })).toHaveAttribute('href', '/film/work-1');
  expect(document.querySelectorAll('[data-item-id]')).toHaveLength(8);
  expect(screen.getByText(/not yet checked; these are not confirmed defects/)).toBeInTheDocument();
  const motionRow = document.querySelector('[data-item-id="motion:0"]');
  expect(motionRow.querySelector('details').open).toBe(false);
  expect(within(priority).getByText('Expected prop is absent')).toBeInTheDocument();

  const player = screen.getByLabelText('Exported video');
  const play = vi.spyOn(player, 'play').mockResolvedValue();
  fireEvent.click(within(motionRow).getByRole('button', { name: /Seek to 1.500 s/ }));
  expect(player.currentTime).toBe(1.5);
  fireEvent.click(within(motionRow).getByRole('button', { name: 'Loop window' }));
  expect(player.currentTime).toBe(1);
  expect(play).toHaveBeenCalledOnce();
  expect(screen.getByText(/Looping 1.00–2.04 s/)).toBeInTheDocument();
  player.currentTime = 2.1;
  fireEvent.timeUpdate(player);
  expect(player.currentTime).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Stop looping' }));
  player.currentTime = 2.2;
  fireEvent.timeUpdate(player);
  expect(player.currentTime).toBe(2.2);
  // Confirmed missing items can seek to the reviewer’s actual time, even without an edit mapping.
  fireEvent.click(within(document.querySelector('[data-item-id="confirmed"]')).getByRole('button', { name: /Seek to 3.00 s/ }));
  expect(player.currentTime).toBe(3);

  fireEvent.click(screen.getByRole('button', { name: 'Copy confirmed corrections (1)' }));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining('Confirmed missing moment — missing: Expected prop is absent'), 'Confirmed corrections copied');
  expect(copy.mock.calls.at(-1)[0]).not.toContain('Expected action 0');
  const toggle = screen.getByRole('button', { name: 'Show expected checklist (96 other checks)' });
  fireEvent.click(toggle);
  expect(document.querySelectorAll('[data-item-id]')).toHaveLength(104);
  expect(document.querySelector('[data-item-id="script:95"]')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Hide expected checklist' }));
  expect(document.querySelector('[data-item-id="script:95"]').closest('ol')).toHaveAttribute('hidden');
});


it('reports distinct motion, correction and note counts, retaining cleared motion and its evidence in the checklist', async () => {
  const missingMotion = { ...motion, id: 'motion:missing', label: 'Confirmed jump',
    verdict: { value: 'missing', startSec: 1.5, endSec: 1.542, evidenceKind: 'visual', observation: 'A jump needs correction' } };
  const cleared = { ...motion, id: 'motion:cleared', label: 'Intentional repeat',
    verdict: { value: 'observed', startSec: 1.5, endSec: 1.542, evidenceKind: 'visual', observation: 'Intentional stutter' } };
  const uncertain = { ...motion, id: 'motion:uncertain', label: 'Possible repeat',
    verdict: { value: 'unverified', startSec: 1.5, endSec: 1.542, evidenceKind: 'visual', observation: 'Revisit this' } };
  const note = { ...cue, id: 'note', added: true, label: 'Listen again' };
  const missingNote = { ...cue, id: 'missing-note', added: true, label: 'Confirmed missing cue',
    verdict: { value: 'missing', startSec: 5, endSec: 6, evidenceKind: 'listening', observation: 'Cue absent' } };
  api.startExportReview.mockResolvedValue(reviewOf([motion, missingMotion, cleared, uncertain, note, missingNote], {
    motionScan: { status: 'complete', reason: null, covered: [{ startSec: 0, endSec: 7.5 }] },
  }));
  renderPanel();
  const priority = await screen.findByRole('region', { name: 'Review candidates and notes' });
  expect(screen.getByText(/2 confirmed missing or needing a fix · 2 motion candidates to inspect · 1 reviewer note/)).toBeInTheDocument();
  expect(screen.getByText('Motion scanned for all 7.50 s: 4 motion candidates flagged.')).toBeInTheDocument();
  expect(within(priority).getByRole('heading', { name: 'Review candidates and notes (5)' })).toBeInTheDocument();
  expect(within(priority).getByText('A jump needs correction')).toBeInTheDocument();
  expect(within(priority).getByText('Revisit this')).toBeInTheDocument();
  expect(within(document.querySelector('[data-item-id="motion:missing"]')).getByRole('link', { name: 'Shot' })).toHaveAttribute('href', links.shot);
  expect(document.querySelector('[data-item-id="motion:cleared"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Copy confirmed corrections (2)' }));
  expect(copy.mock.calls.at(-1)[0]).toContain('Confirmed jump');
  expect(copy.mock.calls.at(-1)[0]).toContain('Confirmed missing cue');
  expect(copy.mock.calls.at(-1)[0]).not.toContain('Intentional repeat');
  fireEvent.click(screen.getByRole('button', { name: 'Show expected checklist (1 other checks)' }));
  const clearedRow = document.querySelector('[data-item-id="motion:cleared"]');
  expect(clearedRow).toHaveTextContent('Looks right');
  expect(clearedRow).toHaveTextContent('Intentional stutter');
  expect(within(clearedRow).getByRole('link', { name: 'Shot' })).toHaveAttribute('href', links.shot);
});
