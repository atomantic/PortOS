import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { normalizeCodeAnimationBenchmarkParams } from '../../../../../../server/lib/codeAnimation/benchmarkParams.js';
import { CODE_ANIMATION_BEAT_VIDEO } from '../../../../../../server/lib/codeAnimation/benchmarkCatalog.js';

const listUniverseNames = vi.hoisted(() => vi.fn());
const listCodeAnimationTasks = vi.hoisted(() => vi.fn());
vi.mock('../../../../services/apiNavNames', () => ({ listUniverseNames }));
vi.mock('../../../../services/apiCodeAnimation', () => ({ listCodeAnimationTasks }));
vi.mock('../../../../hooks/useTaskPrompt', () => ({ default: () => ({ detail: null, error: null, setPrompt: () => {} }) }));
vi.mock('../../../../hooks/useToolUseModelIds.js', () => ({ default: () => ({ idsByProvider: null, loaded: false }) }));
vi.mock('../../../../hooks/useCodeReviewDefaults', () => ({ useCodeReviewDefaults: () => ({ reviewers: [], usernames: [], optionalReviewers: [], reviewerMaxRounds: {} }) }));
vi.mock('../../../../hooks/useReviewerModelOptions', () => ({ default: () => ({ optionsByReviewer: {}, freeText: {}, unavailable: {}, loaded: true }) }));

import GlobalConfigControls from './GlobalConfigControls';

const BRIEFS = [
  { id: 'story-baseline-v5', label: 'Fixed brief', durations: [30, 60, 90, 150], defaultDurationSec: 30, acceptsSeed: false },
  { id: 'story-last-resort-variations-v4', label: 'Variations', durations: [30, 60, 90, 150], defaultDurationSec: 30, acceptsSeed: true },
  { id: 'custom-00000000-0000-4000-8000-000000000000', label: 'My brief', durations: [45], defaultDurationSec: 45, acceptsSeed: false, custom: true },
  { ...CODE_ANIMATION_BEAT_VIDEO, acceptsSeed: false },
];

beforeEach(() => {
  listUniverseNames.mockReset().mockResolvedValue([{ id: 'u1', name: 'Example Universe' }]);
  listCodeAnimationTasks.mockReset().mockResolvedValue({ tasks: BRIEFS });
});

/** The card over a server that stores the whole bag; a benchmark choice goes through the server's own check. */
async function renderCard(taskType, taskMetadata, config = {}) {
  let stored = taskMetadata;
  const onDirtyChange = vi.fn();
  const onUpdate = vi.fn(async (_type, patch) => {
    const { codeAnimationBenchmark, ...rest } = patch.taskMetadata;
    stored = codeAnimationBenchmark ? { ...rest, codeAnimationBenchmark: normalizeCodeAnimationBenchmarkParams(codeAnimationBenchmark) } : rest;
    return true;
  });
  await act(async () => render(<GlobalConfigControls taskType={taskType}
    config={{ type: 'on-demand', enabled: true, programmatic: true, status: {}, taskMetadata, ...config }}
    onUpdate={onUpdate} onTrigger={() => {}} onDirtyChange={onDirtyChange} providers={[{ id: 'example', name: 'Example', type: 'cli', enabled: true, models: ['example-model'] }]} apps={[]} activeProviderId="example" setUpdating={() => {}} allTaskTypes={[]} />));
  return { stored: () => stored, onUpdate, onDirtyChange };
}
const choose = (label, value) => act(async () => fireEvent.change(screen.getByLabelText(label), { target: { value } }));

describe('bible task settings', () => {
  const shipped = { universeId: 'all', scope: 'all', depth: 'full', maxEntries: 10 };

  it('stores one universe and 3 entries per run, and says what the next run does', async () => {
    const card = await renderCard('universe-bible-describe', shipped);
    expect(screen.getByText('Next run: up to 10 entries with blank fields, in the first universe that has some.')).toBeInTheDocument();

    await choose('Universe', 'u1');
    await choose('What to describe', 'places');
    await choose('Depth', 'core');
    const entries = screen.getByLabelText(/Entries per run/);
    fireEvent.change(entries, { target: { value: '3' } });
    expect(card.onDirtyChange).toHaveBeenLastCalledWith(true);
    await act(async () => fireEvent.blur(entries));

    expect(card.stored()).toEqual({ universeId: 'u1', scope: 'places', depth: 'core', maxEntries: 3 });
    expect(screen.getByText('Next run: up to 3 places with blank core fields, in Example Universe.')).toBeInTheDocument();
  });

  it.each([['900', 50], ['0', 1], ['', 10]])('keeps %j entries per run inside the range the server takes', async (typed, kept) => {
    const card = await renderCard('universe-bible-describe', shipped);
    const entries = screen.getByLabelText(/Entries per run/);
    fireEvent.change(entries, { target: { value: typed } });
    await act(async () => fireEvent.blur(entries));
    expect(card.stored().maxEntries).toBe(kept);
  });

  it('keeps typed entries per run after a failed save, and sends them again on the next blur', async () => {
    const card = await renderCard('universe-bible-describe', shipped);
    card.onUpdate.mockResolvedValueOnce(false);
    const entries = screen.getByLabelText(/Entries per run/);
    fireEvent.change(entries, { target: { value: '3' } });
    await act(async () => fireEvent.blur(entries));
    expect(entries).toHaveValue(3);
    expect(card.onDirtyChange).toHaveBeenLastCalledWith(true);
    await act(async () => fireEvent.blur(entries));
    expect(card.stored().maxEntries).toBe(3);
    expect(card.onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('shows a deleted universe as unavailable and lets it be changed', async () => {
    const card = await renderCard('universe-bible-images', { universeId: 'gone', scope: 'all', maxEntries: 10, requireDescribed: false });
    expect(screen.getByLabelText('Universe')).toHaveDisplayValue('Saved universe (unavailable)');
    expect(screen.getByText(/no longer exists/)).toBeInTheDocument();
    await choose('Universe', 'all');
    expect(card.stored().universeId).toBe('all');
  });

  it('does not call a universe deleted when the list could not be read', async () => {
    listUniverseNames.mockRejectedValue(new Error('offline'));
    await renderCard('universe-bible-images', { ...shipped, universeId: 'u1' });
    expect(screen.getByLabelText('Universe')).toHaveDisplayValue('Saved universe');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load universes');
  });

  it('offers "Only entries with a description" for images where entries can lack one', async () => {
    const card = await renderCard('universe-bible-images', { universeId: 'all', scope: 'all', maxEntries: 10, requireDescribed: false });
    expect(screen.queryByLabelText('Depth')).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByLabelText('Only entries with a description')));
    expect(card.stored().requireDescribed).toBe(true);
    await choose('What to render', 'variations');
    expect(screen.queryByLabelText('Only entries with a description')).not.toBeInTheDocument();
  });
});

describe('benchmark settings', () => {
  const type = 'code-animation-benchmark';
  const bag = (codeAnimationBenchmark) => ({ codeAnimationBenchmark });

  it('stores a brief and a length, and shows them again', async () => {
    const card = await renderCard(type, bag({ taskId: 'story-baseline-v5' }), { providerId: 'example' });
    expect(screen.getByLabelText('Seconds')).toHaveValue('30');
    await choose('Seconds', '90');
    await choose('Brief', 'story-last-resort-variations-v4');
    expect(card.stored()).toEqual(bag({ taskId: 'story-last-resort-variations-v4', durationSec: 90 }));
    expect(screen.getByLabelText('Brief')).toHaveDisplayValue('Variations');
    expect(screen.getByLabelText('Seconds')).toHaveValue('90');
    expect(screen.getByText('Next run: Variations, 90 seconds.')).toBeInTheDocument();
  });

  it('defaults to 75 seconds after an incompatible brief and stores the selected music video length', async () => {
    const card = await renderCard(type, bag({ taskId: 'story-last-resort-variations-v4', durationSec: 150, seed: 'Colder light.' }));
    await choose('Brief', 'story-beat-video-v2');
    expect(screen.getByLabelText('Seconds')).toHaveValue('75');
    expect(card.stored()).toEqual(bag({ taskId: 'story-beat-video-v2' }));
    await choose('Seconds', '63');
    expect(card.stored()).toEqual(bag({ taskId: 'story-beat-video-v2', durationSec: 63 }));
  });

  it('drops a length or a seed the next brief cannot take, and keeps extra models', async () => {
    const models = [{ backend: 'example', modelId: 'example-model' }];
    const card = await renderCard(type, bag({ taskId: 'story-last-resort-variations-v4', durationSec: 60, seed: 'Colder light.', models }));
    await choose('Brief', BRIEFS[2].id);
    expect(screen.getByLabelText('Seconds')).toHaveValue('45');
    await choose('Brief', 'story-baseline-v5');
    expect(card.stored()).toEqual(bag({ taskId: 'story-baseline-v5', models }));
  });

  it('says that nothing runs without a provider, or when the saved brief is gone', async () => {
    await renderCard(type, bag({ taskId: 'story-baseline-v5' }));
    expect(screen.getByText('Choose a provider above. Until then a run does nothing.')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Choose a provider' })).toBeInTheDocument();
    listCodeAnimationTasks.mockResolvedValue({ tasks: BRIEFS.slice(0, 2) });
    await renderCard(type, bag({ taskId: BRIEFS[2].id }), { providerId: 'example' });
    expect(screen.getByText(/The saved brief no longer exists/)).toBeInTheDocument();
  });
});

it.each([
  ['universe-bible-images', 'Renders on the image backend of the universe, or the one in Media Gen Settings.'],
  ['music-video-autopilot', 'Provider and model are set in Video settings.'],
])('says where %s gets its model from and offers no picker a run would ignore', async (taskType, note) => {
  await renderCard(taskType, {});
  expect(screen.getByText(note)).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /Default \(active/ })).not.toBeInTheDocument();
});

it('offers a task that PortOS runs itself no drain and no agent options', async () => {
  await renderCard('universe-bible-describe', {});
  expect(screen.getByRole('button', { name: /^Prompt & dependencies/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Schedule & execution options/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /agent options/ })).not.toBeInTheDocument();
});

it('keeps a drain that was saved before visible, so it can be turned off', async () => {
  await renderCard('universe-bible-describe', {}, { perpetual: true, autoStart: false });
  expect(screen.getByRole('button', { name: /^Schedule & execution options/ })).toBeInTheDocument();
});
