import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { findEnabledByRole } from '../../test/enabledBarrier.js';

const toastMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toastMocks }));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'writer', name: 'Writer' }),
}));
vi.mock('../../hooks/useFableLoomAiRun', () => ({
  default: () => ({ run: null, begin: () => '00000000-0000-4000-8000-000000000001', fail: vi.fn() }),
}));

vi.mock('../../services/apiFableLoom.js', () => ({
  generateLoomEpisodeOutline: vi.fn(),
  startLoomEpisodeShotRun: vi.fn(),
  getLoomEpisodeShotRun: vi.fn(async () => null),
  cancelLoomEpisodeShotRun: vi.fn(),
  getLoom: vi.fn(),
  applyLoomEpisodeShots: vi.fn(),
  reviewLoomEpisodeOutline: vi.fn(),
  updateLoomEpisode: vi.fn(),
  validateLoomEpisodeOutline: vi.fn(),
}));

vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
import socket from '../../services/socket';
import { getActiveProvider } from '../../services/apiDefaultModel.js';
import { generateLoomEpisodeOutline, updateLoomEpisode, validateLoomEpisodeOutline, startLoomEpisodeShotRun } from '../../services/apiFableLoom.js';
import { analyzeEpisodeOutline } from '../../../../server/lib/fableLoom/fableLoomOutline.js';
import LoomEpisodeOutlinePlanner from './LoomEpisodeOutlinePlanner';

const outline = {
  version: 1,
  startKey: 's1',
  scenes: [
    { key: 's1', title: 'Signal', summary: 'A signal arrives.', playbackMode: 'cut', audienceConnection: 'disconnected', transitions: [{ targetKey: 's2', intent: 'follow it' }] },
    { key: 's2', title: 'Choice', summary: 'The signal demands a cost.', playbackMode: 'decision', audienceConnection: 'connected', transitions: [{ targetKey: 's3', intent: 'answer' }, { targetKey: 's4', intent: 'wait' }] },
    { key: 's3', title: 'Answer', summary: 'The answer opens a door.', playbackMode: 'cut', isEnding: true, endingLabel: 'Open door', transitions: [] },
    { key: 's4', title: 'Wait', summary: 'The silence grows.', playbackMode: 'cut', isEnding: true, endingLabel: 'Long night', transitions: [] },
  ],
  validation: { status: 'valid', issues: [] },
};

const loom = { id: 'loom-1', name: 'Example Loom', episodes: [] };
const episode = { id: 'ep-1', number: 1, title: 'Pilot', synopsis: 'A signal arrives.', nodes: [], storyOutline: outline };

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue({ id: 'writer', name: 'Writer' });
});

describe('LoomEpisodeOutlinePlanner', () => {
  it('shows the beat arc, sends the fixed default model on expand, and sends no provider in Auto', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'writer', providerName: 'Writer', model: 'example-model', effort: 'low' }));
    const user = userEvent.setup();
    const onExpand = vi.fn();
    const view = render(<LoomEpisodeOutlinePlanner open loom={loom} episode={episode} onLoomUpdate={vi.fn()} onExpand={onExpand} />);

    expect(screen.getByRole('heading', { name: 'Story beats → teleplay' })).toBeInTheDocument();
    expect(screen.getByText('Signal')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Default model: Writer · example-model · low/ })).toBeInTheDocument();
    const expand = screen.getByRole('button', { name: 'Expand validated outline to teleplay' });
    expect(expand).toBeEnabled();
    await user.click(expand);
    expect(onExpand).toHaveBeenCalledWith({ providerId: 'writer', model: 'example-model', effort: 'low' });
    view.unmount();

    localStorage.removeItem('portos.defaultModel.browserPick');
    onExpand.mockClear();
    render(<LoomEpisodeOutlinePlanner open loom={loom} episode={episode} onLoomUpdate={vi.fn()} onExpand={onExpand} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Expand validated outline to teleplay' }));
    expect(onExpand).toHaveBeenCalledWith({});
  });

  it('requires fresh validation when the same episode receives a draft outline', async () => {
    const user = userEvent.setup();
    const validation = { issues: [], stats: { sceneCount: 4, decisionCount: 1, endingCount: 2, errorCount: 0 } };
    const validatedEpisode = { ...episode, storyOutline: { ...outline } };
    const validatedLoom = { ...loom, episodes: [validatedEpisode] };
    validateLoomEpisodeOutline.mockResolvedValue({
      loom: validatedLoom, outline: validatedEpisode.storyOutline, validation,
    });
    const onLoomUpdate = vi.fn();
    const onExpand = vi.fn();
    const planner = (record) => (
      <LoomEpisodeOutlinePlanner open loom={loom} episode={record} onLoomUpdate={onLoomUpdate} onExpand={onExpand} />
    );
    const { rerender } = render(planner(episode));

    await user.click(screen.getByRole('button', { name: 'Validate outline' }));
    await waitFor(() => expect(onLoomUpdate).toHaveBeenCalledWith(validatedLoom));
    rerender(planner(validatedEpisode));
    expect(screen.getByText('4 beats · 1 choices · 2 endings')).toBeInTheDocument();
    const expand = screen.getByRole('button', { name: 'Expand validated outline to teleplay' });
    expect(expand).toBeEnabled();

    rerender(planner({
      ...episode, title: 'Revised pilot',
      storyOutline: { ...outline, validation: { status: 'draft', issues: [] } },
    }));
    expect(screen.getByText('Outline is a draft')).toBeInTheDocument();
    expect(expand).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Validate outline' }));
    await findEnabledByRole('button', { name: 'Expand validated outline to teleplay' });
  });

  it('preserves unsaved log-lines when the server updates the same episode', async () => {
    const user = userEvent.setup();
    const planner = (record) => <LoomEpisodeOutlinePlanner open loom={loom} episode={record} />;
    const { rerender } = render(planner(episode));

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    const summary = screen.getByLabelText('Log-line / summary');
    await user.type(summary, ' It names a ship.');
    rerender(planner({
      ...episode, synopsis: 'A changed synopsis.',
      storyOutline: { ...outline, validation: { status: 'draft', issues: [] } },
    }));

    expect(summary).toHaveValue('A signal arrives. It names a ship.');
    expect(screen.getByRole('button', { name: 'Save & validate' })).toBeEnabled();
  });

  it('saves an unsaved log-line together with a beat that AI feedback changed meanwhile', async () => {
    const user = userEvent.setup();
    updateLoomEpisode.mockResolvedValue({ ...loom, episodes: [episode] });
    const planner = (record) => <LoomEpisodeOutlinePlanner open loom={loom} episode={record} onLoomUpdate={vi.fn()} />;
    const { rerender } = render(planner(episode));

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    await user.type(screen.getByLabelText('Log-line / summary'), ' It names a ship.');
    rerender(planner({ ...episode, storyOutline: {
      ...outline, scenes: outline.scenes.map((scene) => (scene.key === 's2' ? { ...scene, title: 'The harder choice' } : scene)),
    } }));
    await user.click(screen.getByRole('button', { name: 'Save outline' }));

    const { scenes } = updateLoomEpisode.mock.calls[0][2].storyOutline;
    expect(scenes[0].summary).toBe('A signal arrives. It names a ship.');
    expect(scenes[1].title).toBe('The harder choice');
  });

  it('preserves unsaved beat and path edits when an AI refresh is canceled', async () => {
    const user = userEvent.setup();
    const onLoomUpdate = vi.fn();
    render(<LoomEpisodeOutlinePlanner open loom={loom} episode={episode} onLoomUpdate={onLoomUpdate} />);

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    const summary = screen.getByRole('textbox', { name: 'Log-line / summary' });
    await user.type(summary, ' It names a ship.');
    await user.click(screen.getByRole('button', { name: '+ Add path' }));
    const path = screen.getByRole('textbox', { name: 'Path 2 choice label for Signal' });
    await user.type(path, 'look aboard');

    await user.click(screen.getByRole('button', { name: 'Refresh with AI' }));
    expect(screen.getByRole('group', { name: 'Replace the saved outline and discard your unsaved edits?' })).toBeInTheDocument();
    expect(generateLoomEpisodeOutline).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(summary).toHaveValue('A signal arrives. It names a ship.');
    expect(path).toHaveValue('look aboard');
    expect(screen.getByRole('button', { name: 'Save outline' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Refresh with AI' })).toHaveFocus();
    expect(generateLoomEpisodeOutline).not.toHaveBeenCalled();
    expect(onLoomUpdate).not.toHaveBeenCalled();
  });

  it('only replaces a saved outline after the refresh is confirmed', async () => {
    const user = userEvent.setup();
    const nextOutline = { ...outline, scenes: [{ ...outline.scenes[0], title: 'New beat' }], validation: { status: 'draft', issues: [] } };
    const nextLoom = { ...loom, episodes: [{ ...episode, storyOutline: nextOutline }] };
    const { promise, resolve } = Promise.withResolvers();
    generateLoomEpisodeOutline.mockReturnValueOnce(promise);
    const onLoomUpdate = vi.fn();
    render(<LoomEpisodeOutlinePlanner open loom={loom} episode={episode} onLoomUpdate={onLoomUpdate} />);

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    const playback = screen.getByRole('combobox', { name: 'Playback' });
    const audience = screen.getByRole('combobox', { name: 'Audience channel' });
    expect(playback).toHaveValue('cut');
    expect(audience).toHaveValue('disconnected');

    await user.click(screen.getByRole('button', { name: 'Refresh with AI' }));
    expect(screen.getByRole('group', { name: 'Replace the saved outline with a new AI draft?' })).toBeInTheDocument();
    expect(generateLoomEpisodeOutline).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Replace outline' }));

    expect(playback).toBeDisabled();
    expect(audience).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();
    await act(async () => resolve({
      outline: nextOutline, loom: nextLoom, validation: { issues: [], stats: { errorCount: 0 } },
    }));
    expect(screen.getByText('New beat')).toBeInTheDocument();
    expect(screen.getByText('Outline is a draft')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh with AI' })).toBeEnabled();
    expect(generateLoomEpisodeOutline).toHaveBeenCalledTimes(1);
    expect(onLoomUpdate).toHaveBeenCalledWith(nextLoom);
  });

  it('saves edited log-lines before the deterministic validation request', async () => {
    const user = userEvent.setup();
    const updatedLoom = { ...loom, episodes: [{ ...episode, storyOutline: { ...outline, validation: { status: 'draft', issues: [] } } }] };
    updateLoomEpisode.mockResolvedValueOnce(updatedLoom);
    validateLoomEpisodeOutline.mockResolvedValueOnce({
      loom: { ...updatedLoom, episodes: [{ ...episode, storyOutline: { ...outline, validation: { status: 'valid', issues: [] } } }] },
      outline: { ...outline, validation: { status: 'valid', issues: [] } },
      validation: { issues: [], stats: { sceneCount: 4, decisionCount: 1, endingCount: 2, errorCount: 0 } },
    });
    render(<LoomEpisodeOutlinePlanner open loom={loom} episode={episode} onLoomUpdate={vi.fn()} />);

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    const summary = screen.getByLabelText('Log-line / summary');
    await user.clear(summary);
    await user.type(summary, 'The signal names a living ship.');
    await user.click(screen.getByRole('button', { name: 'Save & validate' }));

    await waitFor(() => expect(updateLoomEpisode).toHaveBeenCalled());
    expect(validateLoomEpisodeOutline).toHaveBeenCalledWith('loom-1', 'ep-1', { silent: true });
    expect(await screen.findByText('Outline is structurally valid')).toBeInTheDocument();
  });

  it('offers to replace an older teleplay when only outline-to-scene sync is invalid', async () => {
    const user = userEvent.setup();
    const onExpand = vi.fn();
    const replacementOutline = {
      ...outline,
      validation: {
        status: 'invalid',
        issues: [{
          code: 'TELEPLAY_SCENE_CONTRACT_MISMATCH',
          severity: 'error',
          message: 'The revised beat no longer matches the old teleplay scene contract.',
          sceneKey: 's1',
        }],
      },
    };
    const expandedEpisode = {
      ...episode,
      nodes: [{ id: 's1', title: 'Old scene' }],
      storyOutline: replacementOutline,
    };

    render(
      <LoomEpisodeOutlinePlanner
        open
        loom={loom}
        episode={expandedEpisode}
        onLoomUpdate={vi.fn()}
        onExpand={onExpand}
      />,
    );

    expect(screen.getByText('Outline is ready to replace the old teleplay')).toBeInTheDocument();
    const replace = screen.getByRole('button', { name: 'Replace old teleplay from this outline' });
    expect(replace).toBeEnabled();
    await user.click(replace);
    expect(onExpand).toHaveBeenCalledTimes(1);
  });

  it('can bring an outline that differs from its scenes up to date with them', async () => {
    const user = userEvent.setup();
    const nodes = outline.scenes.map(({ key, transitions, ...scene }) => ({
      ...scene, id: key, prose: scene.summary,
      transitions: transitions.map(({ targetKey, intent }) => ({ targetNodeId: targetKey, intent })),
    }));
    nodes[0].title = 'A clear signal';
    const stale = { ...outline, validation: { status: 'invalid', issues: [
      { code: 'TELEPLAY_SCENE_CONTRACT_MISMATCH', severity: 'error', message: 'Beat "Signal" differs.' },
      { code: 'CHALLENGE_PHASE_MISSING', severity: 'error', message: 'A phase is missing.' },
    ] } };
    updateLoomEpisode.mockResolvedValue({ episodes: [] });
    validateLoomEpisodeOutline.mockResolvedValue({ loom, outline, validation: { issues: [], stats: { errorCount: 0 } } });
    render(<LoomEpisodeOutlinePlanner open loom={loom} episode={{ ...episode, nodes, startNodeId: 's1', storyOutline: stale }} onLoomUpdate={vi.fn()} onExpand={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Keep the scenes and update this outline' }));
    expect(await screen.findByText('Outline is structurally valid')).toBeInTheDocument();
    const saved = updateLoomEpisode.mock.calls[0][2].storyOutline;
    expect(saved.scenes.map((beat) => beat.title)).toEqual(['A clear signal', 'Choice', 'Answer', 'Wait']);
    expect(saved.scenes[0].summary).toBe('A signal arrives.');
    expect(screen.queryByRole('button', { name: 'Keep the scenes and update this outline' })).toBeNull();
  });

  it('lets a beat drop a plot point that was given to another episode', async () => {
    const user = userEvent.setup();
    const mapped = {
      ...outline,
      scenes: outline.scenes.map((scene) => (scene.key === 's1' ? { ...scene, plotPointId: 'plot-vault' } : scene)),
      validation: { status: 'invalid', issues: [{ severity: 'error', code: 'WRONG_EPISODE_PLOT_POINT', message: '"Signal" uses a plot point assigned to another episode.' }] },
    };
    render(<LoomEpisodeOutlinePlanner
      open
      loom={{ ...loom, seriesPlan: { plotPoints: [
        { id: 'plot-vault', title: 'Open the vault', episodeId: 'ep-2' },
        { id: 'plot-other', title: 'Not used here', episodeId: 'ep-2' },
      ] } }}
      episode={{ ...episode, storyOutline: mapped }}
      onLoomUpdate={vi.fn()}
    />);
    await user.click(screen.getByRole('button', { name: /Signal/ }));
    const select = screen.getByRole('combobox', { name: 'Mapped plot point' });
    expect([...select.options].map((option) => option.textContent)).toEqual(['Not mapped', 'Open the vault (another episode)']);
    await user.selectOptions(select, 'Not mapped');
    updateLoomEpisode.mockResolvedValue({ episodes: [] });
    await user.click(screen.getByRole('button', { name: 'Save outline' }));
    expect(updateLoomEpisode.mock.calls[0][2].storyOutline.scenes[0].plotPointId).toBeNull();
  });

  it('maps a playable challenge and its production phase onto a concrete beat', async () => {
    const user = userEvent.setup();
    const challengeLoom = {
      ...loom,
      seriesPlan: {
        plotPoints: [{
          id: 'plot-lock', kind: 'challenge', title: 'Open the sealed door',
          description: 'Recall the planted code.', episodeId: 'ep-1',
        }],
      },
    };
    updateLoomEpisode.mockImplementation(async (_loomId, _episodeId, patch) => ({
      ...challengeLoom,
      episodes: [{ ...episode, storyOutline: patch.storyOutline }],
    }));
    render(
      <LoomEpisodeOutlinePlanner
        open loom={challengeLoom} episode={episode} onLoomUpdate={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('outline-beat-s1').querySelector('button'));
    await user.selectOptions(screen.getByLabelText('Mapped plot point'), 'plot-lock');
    await user.selectOptions(screen.getByLabelText('Challenge phase'), 'failure');
    await user.click(screen.getByRole('button', { name: 'Save outline' }));

    await waitFor(() => expect(updateLoomEpisode).toHaveBeenCalledWith(
      'loom-1',
      'ep-1',
      expect.objectContaining({
        storyOutline: expect.objectContaining({
          scenes: expect.arrayContaining([expect.objectContaining({
            key: 's1', plotPointId: 'plot-lock', challengePhase: 'failure',
          })]),
        }),
      }),
      { silent: true },
    ));
  });
});

it('names what else the series needs before this episode can be expanded', async () => {
  const other = { id: 'ep-2', number: 2, title: 'Next', nodes: [] };
  render(<LoomEpisodeOutlinePlanner open loom={{ ...loom, participationMode: 'protagonist', episodes: [episode, other] }} episode={episode} onLoomUpdate={vi.fn()} onExpand={vi.fn()} />);
  expect(await screen.findByText('Episode 2 has no beat outline yet.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Expand validated outline/ })).toBeDisabled();
});

it('says that a beat has no challenge phase yet, as validation does', async () => {
  const user = userEvent.setup();
  const challenge = { id: 'gate', kind: 'challenge', title: 'Open the gate', episodeId: 'ep-1' };
  const beat = { ...outline.scenes[0], plotPointId: 'gate', challengePhase: null };
  const mapped = { ...episode, storyOutline: { ...outline, scenes: [beat, ...outline.scenes.slice(1)] } };
  const { issues } = analyzeEpisodeOutline({ ...loom, episodes: [mapped], seriesPlan: { plotPoints: [challenge] } }, mapped);
  expect(issues.map(({ message }) => message)).toContain('Playable challenge "Open the gate" needs a mapped setup beat.');
  render(<LoomEpisodeOutlinePlanner open loom={{ ...loom, seriesPlan: { plotPoints: [challenge] } }} episode={mapped} onLoomUpdate={vi.fn()} />);
  await user.click(screen.getByRole('button', { name: /Signal/ }));
  expect(screen.getByLabelText('Challenge phase')).toHaveDisplayValue('Not chosen');
  await user.selectOptions(screen.getByLabelText('Challenge phase'), 'setup');
  expect(screen.getByLabelText('Challenge phase')).toHaveDisplayValue('Setup');
});

it('blocks competing outline work until shot planning settles', async () => {
  const run = { id: 'shots-example', loomId: 'loom-1', episodeId: 'ep-1', revision: 1, createdAt: '2026-01-01', status: 'running', message: 'Planning shots' };
  startLoomEpisodeShotRun.mockResolvedValue(run);
  render(<LoomEpisodeOutlinePlanner open loom={loom} episode={{ ...episode, nodes: [{ id: 'scene-1' }] }} onLoomUpdate={vi.fn()} onExpand={vi.fn()} />);
  await userEvent.click(screen.getByRole('button', { name: 'Preview shot split' }));
  expect(screen.getByRole('button', { name: 'Refresh with AI' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Validate outline' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Expand validated outline to teleplay' })).toBeDisabled();
  expect(startLoomEpisodeShotRun).toHaveBeenCalledTimes(1);
  const accept = socket.on.mock.calls.findLast(([name]) => name === 'fableloom:shots:run')[1];
  await act(async () => accept({ ...run, revision: 2, status: 'completed', result: { review: { summary: 'Ready.' }, groups: [] } }));
  await findEnabledByRole('button', { name: 'Expand validated outline to teleplay' });
});
