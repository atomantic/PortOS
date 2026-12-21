import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PlanCoveragePanel from './PlanCoveragePanel.jsx';
import PlanCoverageDrawer from './PlanCoverageDrawer.jsx';
import { checkCoveragePlan, previewCoveragePlan } from '../../services/apiPlanCoverage.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { planCoverage } from '../../../../server/lib/video/coveragePlan.js';
import { checkCoveragePlan as checkPlan } from '../../../../server/lib/video/coveragePlanCheck.js';
import { filmCoverageInput } from '../../../../server/lib/video/coveragePlanInputs.js';
import { filmScript } from '../../../../server/lib/film/filmScript.js';

vi.mock('../../services/apiPlanCoverage.js', () => ({ previewCoveragePlan: vi.fn(), checkCoveragePlan: vi.fn() }));
vi.mock('../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));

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
const filmBuild = (body) => ({ window, marks, preferences, locks }) => filmCoverageInput(filmScript(body), window, { revision: `film:${body.length}`, dialogue, marks, preferences, locks });
const filmPanel = (body, extra = {}) => (
  <PlanCoveragePanel ranges={[{ label: 'Whole film', startSec: 0, endSec: 8 }]} position={1} onJump={vi.fn()} buildInput={filmBuild(body)} {...extra} />
);

const segmentRows = () => within(screen.getByRole('region', { name: 'Coverage plan' })).getAllByRole('listitem');

describe('PlanCoveragePanel', () => {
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

describe('PlanCoverageDrawer (Music Video board)', () => {
  it('plans a sung line across the board cut and shows the mid-word warning the API returns', async () => {
    const project = {
      id: 'mv-example', updatedAt: 'rev-1', cameras: [],
      lyricCues: [{ text: 'Hold me closer in the dark', startSec: 13, endSec: 17.5, words: [
        { w: 'closer', startSec: 13.9, endSec: 14.6, conf: 'matched' }, { w: 'in', startSec: 14.9, endSec: 15.1, conf: 'matched' }, { w: 'the', startSec: 15.15, endSec: 15.3, conf: 'matched' },
      ] }],
      audioAnalysis: { durationSec: 20 },
      scenes: [
        { sceneId: 'verse', startSec: 10, endSec: 15, videoHistoryId: 'v1' },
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
});
