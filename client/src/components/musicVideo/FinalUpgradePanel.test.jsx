import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { finalApprovalPatch } from '../../../../server/lib/musicVideo/musicVideoFinalApproval.js';

const upgradeMusicVideoShots = vi.fn();
vi.mock('../../services/apiMusicVideo.js', () => ({ upgradeMusicVideoShots: (...args) => upgradeMusicVideoShots(...args) }));
vi.mock('../ui/Toast');
vi.mock('../media/RealesrganInstallButton', () => ({
  default: ({ onInstalled }) => <button type="button" onClick={onInstalled}>Install Real-ESRGAN</button>,
}));

const { default: FinalUpgradePanel } = await import('./FinalUpgradePanel.jsx');

const shot = (n, tier = 'draft') => ({
  sceneId: `s${n}`, label: `Shot ${n}`, startSec: n * 2, endSec: n * 2 + 2, prompt: `shot ${n}`, referenceImageId: `f${n}.png`,
  videoHistoryId: `v${n}`, takes: [{ takeId: `t${n}`, kind: 'video', assetId: `v${n}`, tier, status: 'candidate' }],
});
const approve = (scene) => ({ ...scene, ...finalApprovalPatch(scene, true).patch });
const shotName = (scene) => scene.label;

const planFor = (body) => ({
  dryRun: true, method: body.method, totalCostUsd: body.method === 'upscale' ? 0 : 1.5,
  shots: [
    { sceneId: 's0', status: 'ready', method: body.method, costUsd: body.method === 'upscale' ? 0 : 1.5, ...(body.method === 'rerender' ? { resolution: '1080p' } : {}) },
  ],
});

beforeEach(() => { upgradeMusicVideoShots.mockReset(); });

const openPanel = () => fireEvent.click(screen.getByRole('button', { name: /Upgrade drafts to final/ }));

// Uniquely catches an upgrade offered before its price arrives, a price that answers the wrong
// method, and a run that is not the plan the director was shown.
it('prices each method with a dry run before the upgrade runs, then reports each shot', async () => {
  upgradeMusicVideoShots.mockImplementation(async (_id, body) => (body.dryRun ? planFor(body)
    : { ...planFor(body), dryRun: false, results: [{ sceneId: 's0', ok: true, method: body.method, takeId: 'up' }] }));
  const project = { id: 'p1', videoSettings: { backend: 'fal' }, scenes: [approve(shot(0)), shot(1), shot(2, 'final')] };
  render(<FinalUpgradePanel project={project} shotName={shotName} onApprove={vi.fn()} />);
  expect(screen.getByTestId('final-tier-counts').textContent).toContain('2 draft · 1 approved · 1 final');
  openPanel();

  expect(screen.getByTestId('final-upgrade-run').disabled).toBe(true);
  expect(screen.getByTestId('final-upgrade-run').textContent).toContain('pricing…');
  await waitFor(() => expect(screen.getByTestId('final-upgrade-run').textContent).toBe('Upgrade approved (1) · no provider cost'));
  expect(upgradeMusicVideoShots).toHaveBeenLastCalledWith('p1', { method: 'upscale', dryRun: true }, { silent: true });

  fireEvent.click(screen.getByLabelText(/Re-render at final/));
  await waitFor(() => expect(screen.getByTestId('final-upgrade-run').textContent).toBe('Upgrade approved (1) · $1.50'));
  expect(upgradeMusicVideoShots).toHaveBeenLastCalledWith('p1', { method: 'rerender', dryRun: true }, { silent: true });
  expect(screen.getByTestId('final-upgrade-plan').textContent).toContain('Shot 0: re-render at 1080p · $1.50');

  fireEvent.click(screen.getByTestId('final-upgrade-run'));
  await screen.findByTestId('final-upgrade-results');
  expect(upgradeMusicVideoShots).toHaveBeenCalledWith('p1', { method: 'rerender', sceneIds: ['s0'] }, { silent: true });
  expect(screen.getByTestId('final-upgrade-results').textContent).toContain('Shot 0: final render queued; it lands beside the draft');
});

// Uniquely catches a button that still offers a shot whose final render was just paid for.
it('stops offering a shot while its final render runs, and offers it again when that ends', async () => {
  let rendering = false;
  upgradeMusicVideoShots.mockImplementation(async (_id, body) => {
    if (!body.dryRun) { rendering = true; return { results: [{ sceneId: 's0', ok: true, method: 'rerender', jobId: 'j1' }] }; }
    return rendering ? { method: body.method, totalCostUsd: 0, shots: [{ sceneId: 's0', status: 'rendering' }] } : planFor(body);
  });
  const panel = (renderingScenes) => (
    <FinalUpgradePanel project={{ id: 'p1', videoSettings: { backend: 'fal' }, scenes: [approve(shot(0))] }} shotName={shotName} renderingScenes={renderingScenes} onApprove={vi.fn()} />
  );
  const { rerender } = render(panel({}));
  openPanel();
  fireEvent.click(screen.getByLabelText(/Re-render at final/));
  const button = () => screen.getByTestId('final-upgrade-run');
  await waitFor(() => expect(button().textContent).toBe('Upgrade approved (1) · $1.50'));

  fireEvent.click(button());
  await waitFor(() => expect(screen.getByTestId('final-upgrade-plan').textContent).toBe('Shot 0: its final render is still running'));
  expect(button().disabled).toBe(true);
  expect(screen.getByTestId('final-upgrade-results').textContent).toContain('final render queued');

  rerender(panel({ s0: true }));
  await waitFor(() => expect(button().textContent).toBe('Upgrade approved (0) · no provider cost'));
  rendering = false;
  rerender(panel({}));
  await waitFor(() => expect(button().textContent).toBe('Upgrade approved (1) · $1.50'));
  expect(button().disabled).toBe(false);
});

it('bulk-approves the unticked drafts and clears the ticked ones, never touching a final clip', async () => {
  upgradeMusicVideoShots.mockResolvedValue(planFor({ method: 'upscale' }));
  const onApprove = vi.fn().mockResolvedValue(true);
  const project = { id: 'p1', videoSettings: {}, scenes: [approve(shot(0)), shot(1), shot(2, 'final')] };
  render(<FinalUpgradePanel project={project} shotName={shotName} onApprove={onApprove} />);
  openPanel();
  await screen.findByTestId('final-upgrade-plan');
  expect(screen.queryByLabelText('Shot 2')).toBeNull();
  expect(screen.getByLabelText('Shot 0').checked).toBe(true);
  expect(screen.getByLabelText('Shot 1').checked).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Approve all drafts (2)' }));
  expect(onApprove).toHaveBeenLastCalledWith(['s1'], true);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Clear approvals' }).closest('fieldset').disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Clear approvals' }));
  expect(onApprove).toHaveBeenLastCalledWith(['s0'], false);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Clear approvals' }).closest('fieldset').disabled).toBe(false));
});

it('stays hidden until a shot has a clip, and asks for a tick before pricing anything', () => {
  const { rerender } = render(<FinalUpgradePanel project={{ id: 'p1', scenes: [{ sceneId: 's0' }] }} shotName={shotName} onApprove={vi.fn()} />);
  expect(screen.queryByTestId('final-upgrade-panel')).toBeNull();
  rerender(<FinalUpgradePanel project={{ id: 'p1', scenes: [shot(0)] }} shotName={shotName} onApprove={vi.fn()} />);
  openPanel();
  expect(screen.getByText('Tick at least one draft shot to upgrade it.')).toBeTruthy();
  expect(screen.queryByTestId('final-upgrade-run')).toBeNull();
  expect(upgradeMusicVideoShots).not.toHaveBeenCalled();
});

it('drops the plan when an approval stops matching, so a stale price is never offered', async () => {
  upgradeMusicVideoShots.mockResolvedValue(planFor({ method: 'upscale' }));
  const approved = approve(shot(0));
  const { rerender } = render(<FinalUpgradePanel project={{ id: 'p1', scenes: [approved] }} shotName={shotName} onApprove={vi.fn()} />);
  openPanel();
  await screen.findByTestId('final-upgrade-plan');
  // The prompt changed after approval: the tick no longer counts and the plan goes with it.
  rerender(<FinalUpgradePanel project={{ id: 'p1', scenes: [{ ...approved, prompt: 'a new prompt' }] }} shotName={shotName} onApprove={vi.fn()} />);
  expect(screen.queryByTestId('final-upgrade-plan')).toBeNull();
  expect(screen.queryByTestId('final-upgrade-run')).toBeNull();
});

it('displays the SeedVR2 estimate and tracks the queued upscale', async () => {
  const plan = {
    ...planFor({ method: 'upscale' }), upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1440p',
    totalCostUsd: 0.49, shots: [{ sceneId: 's0', status: 'ready', method: 'upscale', costUsd: 0.49 }],
  };
  upgradeMusicVideoShots.mockResolvedValueOnce(plan).mockResolvedValueOnce({
    results: [{ sceneId: 's0', method: 'upscale', ok: true, jobId: 'upscale-s0' }],
  }).mockResolvedValue(plan);
  const onUpscaleQueued = vi.fn();
  render(<FinalUpgradePanel project={{ id: 'p1', scenes: [approve(shot(0))] }} shotName={shotName} onUpscaleQueued={onUpscaleQueued} />);
  openPanel();
  expect(await screen.findByText('fal.ai SeedVR2 · 1440p')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Upgrade approved (1) · $0.49' }));
  expect(await screen.findByText(/Shot 0: upscale queued/)).toBeInTheDocument();
  expect(onUpscaleQueued).toHaveBeenCalledWith('upscale-s0', 's0');
  expect(upgradeMusicVideoShots).toHaveBeenCalledWith('p1', {
    method: 'upscale', sceneIds: ['s0'], upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1440p',
  }, { silent: true });
});

it('offers the Real-ESRGAN install in place while blocked and queues once installed', async () => {
  const blocked = {
    dryRun: true, method: 'upscale', upscaleMethod: 'realesrgan', upscaleTargetResolution: '1080p', totalCostUsd: 0,
    shots: [{
      sceneId: 's0', status: 'upscale-blocked', method: 'upscale', upscaleMethod: 'realesrgan',
      upscalerSupported: true, upscalerInstallTarget: { version: 'v0.2.5.0', sizeBytes: 51_817_124 },
      reason: 'Real-ESRGAN (ncnn Vulkan) is not installed on this machine.',
    }],
  };
  const ready = {
    dryRun: true, method: 'upscale', upscaleMethod: 'realesrgan', upscaleTargetResolution: '1080p', totalCostUsd: 0,
    shots: [{ sceneId: 's0', status: 'ready', method: 'upscale', upscaleMethod: 'realesrgan', costUsd: 0 }],
  };
  upgradeMusicVideoShots
    .mockResolvedValueOnce(blocked)
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({ results: [{ sceneId: 's0', method: 'upscale', ok: true, jobId: 'realesrgan-s0' }] })
    .mockResolvedValue(ready);
  const onUpscaleQueued = vi.fn();
  render(<FinalUpgradePanel project={{ id: 'p1', videoSettings: { upscaleMethod: 'realesrgan' }, scenes: [approve(shot(0))] }} shotName={shotName} onUpscaleQueued={onUpscaleQueued} />);
  openPanel();
  expect(await screen.findByText('Real-ESRGAN · 2×')).toBeInTheDocument();
  expect(screen.getByTestId('final-upgrade-run').disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Install Real-ESRGAN' }));
  await waitFor(() => expect(screen.getByTestId('final-upgrade-run').disabled).toBe(false));
  fireEvent.click(screen.getByTestId('final-upgrade-run'));
  expect(await screen.findByText(/Shot 0: upscale queued/)).toBeInTheDocument();
  expect(onUpscaleQueued).toHaveBeenCalledWith('realesrgan-s0', 's0');
});
