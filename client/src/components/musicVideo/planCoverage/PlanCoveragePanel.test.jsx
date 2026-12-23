import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PlanCoveragePanel from './PlanCoveragePanel.jsx';
import PlanCoverageDrawer from './PlanCoverageDrawer.jsx';
import { checkCoveragePlan, coverageContactSheet, previewCoveragePlan, transcribeCoverageTake } from '../../../services/apiPlanCoverage.js';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import { planCoverage } from '../../../../../server/lib/video/coveragePlan.js';
import { checkCoveragePlan as checkPlan } from '../../../../../server/lib/video/coveragePlanCheck.js';
import { filmCoverageInput } from '../../../../../server/lib/video/coveragePlanInputs.js';
import { filmCoverageApply } from '../../../../../server/lib/video/coveragePlanApply.js';
import { filmScript } from '../../../../../server/lib/film/filmScript.js';

vi.mock('../../../services/apiPlanCoverage.js', () => ({ previewCoveragePlan: vi.fn(), checkCoveragePlan: vi.fn(), transcribeCoverageTake: vi.fn(), coverageContactSheet: vi.fn() }));
vi.mock('../../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));

// The mocked API answers with the shared server planner, so the UI is checked against real API results.
beforeEach(() => {
  vi.resetAllMocks();
  previewCoveragePlan.mockImplementation(async (input) => {
    const plan = planCoverage(input);
    return { plan, check: checkPlan(input, plan) };
  });
  checkCoveragePlan.mockImplementation(async (input, plan) => checkPlan(input, plan));
});

const BODY = 'INT. KITCHEN - NIGHT\n\n[[SHOT ask 4s | close-up on Anna]]\n[[TAKE ask.mp4]]\n\nANNA\nDid you lock the door?\n\n[[SHOT answer 4s | close-up on Ben]]\n[[TAKE answer.mp4]]\n\nBEN\nI thought you did.';
const dialogue = { current: true, offsetSec: 0, lines: [
  { shotId: 'ask', speaker: 'ANNA', text: 'Did you lock the door?', startSec: 0.5, durationSec: 2.5 },
  { shotId: 'answer', speaker: 'BEN', text: 'I thought you did.', startSec: 4.4, durationSec: 1.6 },
] };
const filmBuild = (body, voice = dialogue) => ({ window, marks, preferences, locks, transcript }) => filmCoverageInput(filmScript(body), window, { revision: `film:${body.length}`, dialogue: voice, marks, preferences, locks, transcript });
const filmPanel = (body, extra = {}) => (
  <PlanCoveragePanel ranges={[{ label: 'Whole film', startSec: 0, endSec: 8 }]} position={1} onJump={vi.fn()} buildInput={filmBuild(body)} {...extra} />
);

const segmentRows = () => within(screen.getByRole('region', { name: 'Coverage plan' })).getAllByRole('listitem');

describe('PlanCoveragePanel', () => {
  it('names a retimed take as left out, with the reason', async () => {
    const build = ({ window }) => filmCoverageInput(filmScript(BODY), window, { revision: 'r', finishing: { shots: { ask: { speedFps: 24 } } } });
    render(<PlanCoveragePanel ranges={[{ label: 'Whole film', startSec: 0, endSec: 8 }]} onJump={vi.fn()} buildInput={build} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    expect(await screen.findByText('Takes left out')).toBeTruthy();
    expect(screen.getByText(/ask · ask\.mp4: The shot plays at another speed/)).toBeTruthy();
  });

  it('shows the same timecodes and reasons the API returns for a Film range, and jumps to a shot', async () => {
    const onJump = vi.fn();
    render(filmPanel(BODY, { onJump }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/2 shots · 192\/192 frames at 24 fps/);
    const { plan } = await previewCoveragePlan.mock.results[0].value;
    const rows = segmentRows();
    plan.segments.forEach((segment, i) => {
      expect(rows[i].textContent).toContain(`${segment.startTc}–${segment.endTc}`);
      expect(rows[i].textContent).toContain(segment.reason);
    });
    expect(plan.segments[1].cue.kind).toBe('authored');
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: `Jump to ${plan.segments[1].startTc}` }));
    expect(onJump).toHaveBeenCalledWith(4);
  });

  it('adds an observed glance and held reaction, then keeps a locked shot when recalculating', async () => {
    render(filmPanel(BODY));
    fireEvent.change(screen.getByLabelText('At (s)'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
    fireEvent.change(screen.getByLabelText('Mark observed'), { target: { value: 'reaction' } });
    fireEvent.change(screen.getByLabelText('At (s)'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Hold (s)'), { target: { value: '2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/silence is a valid hold \(observed\)/);
    const sent = previewCoveragePlan.mock.calls[0][0];
    expect(sent.cues.filter((cue) => cue.source === 'observed' && cue.kind !== 'line')).toEqual([
      { kind: 'glance', startSec: 2, source: 'observed' },
      { kind: 'reaction', startSec: 5, endSec: 7.5, source: 'observed' },
    ]);
    fireEvent.click(within(segmentRows()[0]).getByRole('button', { name: 'Lock' }));
    await waitFor(() => expect(checkCoveragePlan).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate (keep locks)' }));
    await waitFor(() => expect(previewCoveragePlan).toHaveBeenCalledTimes(2));
    expect(previewCoveragePlan.mock.calls[1][0].locks).toMatchObject([{ startFrame: 0, locked: true }]);
  });

  it('refuses to export a plan made before the script changed, and exports a current one', async () => {
    const { rerender } = render(filmPanel(BODY));
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/Plays as planned/);
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.stringContaining('Record in,Record out'), 'coverage-plan-0-8s.csv', 'text/csv'));
    rerender(filmPanel(`${BODY}\n`));
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(await screen.findByText('The project changed since this plan was made. Recalculate before exporting.')).toBeTruthy();
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });
});

describe('PlanCoveragePanel apply and take evidence', () => {
  const addGlance = (at) => {
    fireEvent.change(screen.getByLabelText('At (s)'), { target: { value: String(at) } });
    fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
  };

  it('lists the editor edits for a freshly checked plan, runs them only on confirm, and refuses a stale plan', async () => {
    const run = vi.fn();
    const prepareApply = vi.fn((plan) => ({ ...filmCoverageApply(BODY, plan, filmBuild(BODY)({ window: plan.window })), run }));
    const { rerender } = render(filmPanel(BODY, { prepareApply }));
    addGlance(2);
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/Plays as planned/);
    fireEvent.click(screen.getByRole('button', { name: 'Apply to timeline…' }));
    const group = await screen.findByRole('group', { name: 'Apply plan' });
    expect(within(group).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Split ask at 00:00:02:00']);
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(within(group).getByRole('button', { name: 'Apply 1 edit' }));
    expect(await screen.findByText('Applied 1 edit. Plan coverage again to keep refining.')).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/Plays as planned/);
    rerender(filmPanel(`${BODY}\n`, { prepareApply }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to timeline…' }));
    expect(await screen.findByText('The project changed since this plan was made. Recalculate before applying.')).toBeTruthy();
    expect(prepareApply).toHaveBeenCalledTimes(1);
  });

  it('adds opted-in transcript words as observed cues and sets a mark from a contact sheet tile', async () => {
    transcribeCoverageTake.mockResolvedValue({ words: [{ text: 'Did', startSec: 0.5, endSec: 0.7 }, { text: 'you', startSec: 1.4, endSec: 1.6 }], sourceStartSec: 0, sourceEndSec: 4 });
    coverageContactSheet.mockResolvedValue({ sheetUrl: '/data/video-thumbnails/s.png', columns: 2, rows: 1, durationSec: 4, tiles: [{ index: 0, sourceSec: 0, timelineSec: 0 }, { index: 1, sourceSec: 2, timelineSec: 2 }], cuts: [] });
    const media = [{ id: 'ask:ask.mp4', label: 'ask · ask.mp4', filename: 'ask.mp4', syncSec: 0, startSec: 0, endSec: 4 }];
    render(<PlanCoveragePanel ranges={[{ label: 'Whole film', startSec: 0, endSec: 8 }]} onJump={vi.fn()} buildInput={filmBuild(BODY, null)} media={media} transcribe />);
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe take (local Whisper)' }));
    await screen.findByText(/Observed words from transcription: ask · ask\.mp4 2/);
    expect(transcribeCoverageTake).toHaveBeenCalledWith({ filename: 'ask.mp4', syncSec: 0, window: { startSec: 0, endSec: 8 } }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Contact sheet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark at 2s' }));
    expect(screen.getByLabelText('At (s)').value).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: 'Add mark' }));
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/Cut on the glance/);
    const sent = previewCoveragePlan.mock.calls[0][0];
    expect(sent.cues.filter((cue) => cue.source === 'observed')).toEqual([
      { kind: 'word', startSec: 0.5, endSec: 0.7, text: 'Did', source: 'observed' },
      { kind: 'word', startSec: 1.4, endSec: 1.6, text: 'you', source: 'observed' },
      { kind: 'glance', startSec: 2, source: 'observed' },
    ]);
  });
});

describe('PlanCoverageDrawer (Music Video board)', () => {
  it('plans a sung line across the board cut and shows the mid-word warning the API returns', async () => {
    const project = {
      id: 'mv-example', updatedAt: 'rev-1', cameras: [],
      lyricCues: [{ text: 'Hold me closer in the dark', startSec: 13, endSec: 17.5, words: [
        { w: 'closer', startSec: 13.9, endSec: 14.6, conf: 'matched' }, { w: 'in', startSec: 14.9, endSec: 15.1, conf: 'matched' }, { w: 'the', startSec: 15.15, endSec: 15.3, conf: 'matched' },
      ] }],
      audioAnalysis: { durationSec: 20 },
      scenes: [
        { sceneId: 'verse', startSec: 10, endSec: 15, videoHistoryId: 'v1', clipLengthSec: 6 },
        { sceneId: 'crowd', startSec: 15, endSec: 20, videoHistoryId: 'v2' },
      ],
    };
    const onJump = vi.fn();
    render(<PlanCoverageDrawer project={project} activeScene={project.scenes[0]} onJump={onJump} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Whole song' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Plan coverage' }));
    await screen.findByText(/inside the word “in”\. The nearest word gap is at 00:00:15:03\./);
    const { plan } = await previewCoveragePlan.mock.results[0].value;
    expect(plan.segments.map((segment) => segment.startTc)).toEqual(['00:00:00:00', '00:00:10:00', '00:00:15:00']);
    expect(segmentRows()[2].textContent).toContain(plan.segments[2].reason);
    fireEvent.click(screen.getByRole('button', { name: 'Jump to 00:00:15:00' }));
    expect(onJump).toHaveBeenCalledWith({ startSec: 15 });
  });

  it('applies a corrected board cut with the start handle after a fresh check', async () => {
    const project = {
      id: 'mv-apply', updatedAt: 'rev-1', cameras: [], audioAnalysis: { durationSec: 20 },
      scenes: [{ sceneId: 'verse', startSec: 10, endSec: 15, videoHistoryId: 'v1', clipLengthSec: 6 }, { sceneId: 'crowd', startSec: 15, endSec: 20, videoHistoryId: 'v2' }],
    };
    const applySteps = vi.fn(async () => {});
    render(<PlanCoverageDrawer project={project} activeScene={project.scenes[0]} onJump={vi.fn()} applySteps={applySteps} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan coverage' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Whole song' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Plan coverage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Move the cut at 00:00:15:00 one frame later' }));
    await waitFor(() => expect(checkCoveragePlan).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Apply to timeline…' }));
    const group = await screen.findByRole('group', { name: 'Apply plan' });
    expect(within(group).getByText('Move the start of crowd to 00:00:15:01')).toBeTruthy();
    expect(group.textContent).toContain('missing coverage');
    fireEvent.click(within(group).getByRole('button', { name: 'Apply 1 edit' }));
    await waitFor(() => expect(applySteps).toHaveBeenCalledWith([{ kind: 'start', sceneId: 'crowd', startSec: 15.042 }]));
  });
});
