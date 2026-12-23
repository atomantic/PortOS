import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const RUN = '0-4s: Image 1. shot a\n4-8s: Image 2. shot b\n8-12s: Image 3. shot c';
const RULE = { id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' };
const EXPANSION = { id: 'prompt-expansion', label: 'Prompt expansion', text: 'Prompt expansion: disabled' };
const renderMusicVideoSequence = vi.fn(async (_id, { dryRun, houseRules }) => (dryRun
  ? { sentPrompt: houseRules === false ? RUN : `${RUN}\n\n${RULE.text}`, promptAdditions: houseRules === false ? [EXPANSION] : [RULE, EXPANSION] }
  : { jobId: 'job-1' }));
vi.mock('../../../services/apiMusicVideo.js', () => ({ renderMusicVideoSequence }));
vi.mock('../../ui/Toast');

const { default: SceneSequenceCoverage } = await import('./SceneSequenceCoverage.jsx');

const shot = (sceneId, startSec, endSec, extra = {}) => ({
  sceneId, label: `Shot ${sceneId}`, sectionIndex: 0, coverage: 'sequence', startSec, endSec, shotMode: 'cutaway', visualLayer: 'footage',
  set: { id: 'attic' }, protagonist: 'mara', prompt: `shot ${sceneId}`, referenceImageId: `${sceneId}.png`, ...extra,
});
const project = (scenes) => ({ id: 'p1', videoSettings: { backend: 'fal', falModelId: 'minimax/h3-max/reference-to-video' }, scenes });

describe('SceneSequenceCoverage', () => {
  // Uniquely catches a card that hides the timed prompt, its house rules or the disabled-expansion
  // value, or renders the run from a shot other than its first.
  it('shows the run\'s exact prompt from the server and queues it from the first shot, with or without house rules', async () => {
    const p = project([shot('a', 0, 4), shot('b', 4, 8), shot('c', 8, 12), shot('perf', 12, 18, { shotMode: 'performance' })]);
    render(<SceneSequenceCoverage project={p} scene={p.scenes[0]} />);
    expect(screen.getByText(/shot 1 of 3 in one 12s request/)).toBeTruthy();
    expect((await screen.findByText(/0-4s: Image 1\. shot a/)).textContent).toContain('Nobody speaks.');
    fireEvent.click(screen.getByRole('button', { name: /Prompt expansion/ }));
    expect(screen.getAllByText(/Prompt expansion: disabled/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('checkbox', { name: /House rules/ }));
    await waitFor(() => expect(screen.getByText(/0-4s: Image 1\. shot a/).textContent).not.toContain('Nobody speaks.'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Render sequence/ })); });
    expect(renderMusicVideoSequence).toHaveBeenCalledWith('p1', { sceneIds: ['a', 'b', 'c'], houseRules: false }, { silent: true });
    expect(screen.getByRole('checkbox', { name: /House rules/ }).checked).toBe(true);
  });

  it('offers no render on a later shot and says why a shot stays per-shot', () => {
    const p = project([shot('a', 0, 4), shot('b', 4, 8), shot('perf', 8, 14, { shotMode: 'performance' })]);
    const { rerender } = render(<SceneSequenceCoverage project={p} scene={p.scenes[1]} />);
    expect(screen.queryByRole('button', { name: /Render sequence/ })).toBeNull();
    expect(screen.getByText(/on the card of Shot a/)).toBeTruthy();
    rerender(<SceneSequenceCoverage project={p} scene={p.scenes[2]} />);
    expect(screen.getByText(/renders on its own \(performance shots/)).toBeTruthy();
  });
});
