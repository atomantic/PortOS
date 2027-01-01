import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { describe, expect, it, vi } from 'vitest';
import RenderHistory from './RenderHistory.jsx';

const api = vi.hoisted(() => ({ listSketches: vi.fn(), getSketch: vi.fn() }));
vi.mock('../../services/apiCreativeSketches.js', () => api);
vi.mock('../../hooks/useVisionModelIds', () => ({ default: () => ({ idsByProvider: {} }) }));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({ providers: [], availableModels: [], loading: false }) }));
vi.mock('../creative-director/ProjectPreview.jsx', () => ({ default: ({ compactEmpty }) => <div data-compact={compactEmpty}>project preview</div> }));

const recipe = {
  version: 1,
  source: 'digital-twin',
  window: 'month',
  explorationPercent: 35,
  sourceVersion: 'music-taste-v1:example',
  sourceHash: 'example-hash',
  anchors: [{ kind: 'artist', name: 'Example Artist' }],
};

describe('RenderHistory taste-aware runs', () => {
  it('shows bounded recipe/render provenance and submits structured steering tags', async () => {
    const onRate = vi.fn(async () => {});
    render(
      <MemoryRouter>
        <RenderHistory
          runs={[{
            id: 'run-example', ranAt: new Date().toISOString(), status: 'started', projectId: 'cd-example',
            tasteRecipe: recipe,
          }]}
          feedback={[]}
          projectsById={new Map([['cd-example', { id: 'cd-example', musicBed: { engine: 'musicgen', modelId: 'example-model' } }]])}
          projectsLoading={false}
          onRate={onRate}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('Example Artist')).toBeInTheDocument();
    expect(screen.getByText(/35% exploration/)).toBeInTheDocument();
    expect(screen.getByText(/rendered with musicgen · example-model/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More familiar' }));
    fireEvent.click(screen.getByRole('button', { name: 'More experimental' }));
    expect(screen.getByRole('button', { name: 'More familiar' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Like or dislike it to save this choice.');
    fireEvent.click(screen.getByRole('button', { name: 'Like this result' }));
    await waitFor(() => expect(onRate).toHaveBeenCalledWith('run-example', 'up', '', ['more-experimental']));
  });
});

describe('RenderHistory finished tune', () => {
  const tune = { id: 's-tune', run_id: 'run-tune', kind: 'music', status: 'ready', title: 'Slow bell', media_key: 'track:track-1', rating: 'good', note: '', rated_at: 'now' };
  const mount = (run, props) => render(
    <MemoryRouter>
      <RenderHistory
        runs={[{ id: 'run-tune', ranAt: new Date().toISOString(), status: 'completed', projectId: 'cd-tune', ...run }]}
        feedback={[{ runId: 'run-tune', rating: 'up', note: '', tags: ['keep-anchors'] }]}
        projectsById={new Map([['cd-tune', { id: 'cd-tune', status: 'complete' }]])} projectsLoading={false}
        sketchesByRun={new Map([['run-tune', [tune]]])} onRate={vi.fn()} {...props}
      />
    </MemoryRouter>,
  );

  it('keeps the steering buttons of a taste run, shows the saved choice and saves a new one', async () => {
    const onRateSketch = vi.fn(async () => {});
    mount({ tasteRecipe: recipe }, { onRateSketch });
    expect(screen.getByRole('button', { name: 'Keep anchors' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'More experimental' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save feedback for Slow bell' }));
    await waitFor(() => expect(onRateSketch).toHaveBeenCalledWith('s-tune', 'up', '', ['keep-anchors', 'more-experimental']));
  });

  it('stops asking for a like once there is one', () => {
    mount({ tasteRecipe: recipe });
    expect(screen.getByRole('button', { name: 'Keep anchors' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Like or dislike it to save this choice.')).toBeNull();
  });

  it('still shows the reaction from while the run was made, until the finished tune has its own', () => {
    const feedback = [{ id: 'cfeedback-run-tune', runId: 'run-tune', rating: 'down', note: 'Too long', tags: [] }];
    const { unmount } = mount({}, { feedback, sketchesByRun: new Map([['run-tune', [{ ...tune, rating: null, rated_at: null }]]]) });
    expect(screen.getByRole('button', { name: 'Dislike this result' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByDisplayValue('Too long')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open sketch' })).toHaveAttribute('href', '/creative-commission?sketch=s-tune');
    unmount();
    mount({}, { feedback });
    expect(screen.getByRole('button', { name: 'Like Slow bell' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('offers no steering on a run without a taste recipe', () => {
    mount({});
    expect(screen.getByRole('button', { name: 'Like Slow bell' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Keep anchors' })).toBeNull();
  });
});

describe('RenderHistory render state', () => {
  const now = new Date().toISOString();
  const runs = [
    { id: 'run-removed', ranAt: now, status: 'started', projectId: 'cd-gone' },
    { id: 'run-failed', ranAt: now, status: 'failed', error: 'boom', projectId: null },
    { id: 'run-done', ranAt: now, status: 'started', projectId: 'cd-done' },
    { id: 'run-bad', ranAt: now, status: 'started', projectId: 'cd-bad' },
  ];
  const projectsById = new Map([['cd-done', { id: 'cd-done', status: 'complete' }], ['cd-bad', { id: 'cd-bad', status: 'failed' }]]);
  const mount = (props) => render(
    <MemoryRouter>
      <RenderHistory runs={runs} feedback={[]} projectsById={projectsById} projectsLoading={false} onRate={vi.fn()} {...props} />
    </MemoryRouter>,
  );

  it('promotes a compact planning row to a playable card with inline export when the video arrives', () => {
    const history = (project) => (
      <MemoryRouter>
        <RenderHistory runs={[runs[2]]} projectsById={new Map([['cd-done', project]])} onRate={vi.fn()} />
      </MemoryRouter>
    );
    const { rerender } = render(history({ status: 'planning' }));
    expect(screen.getByText('project preview')).toHaveAttribute('data-compact', 'true');
    expect(screen.queryByText('Make a GIF')).toBeNull();
    const note = screen.getByRole('textbox', { name: /Feedback note/ });
    fireEvent.change(note, { target: { value: 'Softer light' } });
    rerender(history({ status: 'complete', finalVideoId: 'job-1' }));
    expect(screen.getByText('project preview')).not.toHaveAttribute('data-compact');
    expect(screen.getByRole('textbox', { name: /Feedback note/ })).toHaveValue('Softer light');
    fireEvent.click(screen.getByText('Make a GIF'));
    expect(screen.getByLabelText('Start (seconds)')).toBeVisible();
    expect(screen.getByRole('link', { name: 'View output' })).toHaveAttribute('href', '/creative-director/cd-done');
  });

  it('shows the project state, never a bare "started", and groups removed renders', () => {
    mount();
    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/boom/)).toBeInTheDocument();
    expect(screen.queryByText(/^started$/)).toBeNull();
    // Only the two live project cards link out; the removed one does not.
    expect(screen.getAllByRole('link', { name: /view output/i })).toHaveLength(2);
    const summary = screen.getByText('1 older render is no longer available');
    expect(summary.closest('details').open).toBe(false);
    fireEvent.click(summary);
    expect(screen.getAllByText('Render removed').length).toBeGreaterThan(0);
    // The removed-render run is still rateable.
    expect(screen.getAllByRole('button', { name: 'Like this result' })).toHaveLength(3);
  });

  it('still shows what a run made after its project is deleted', () => {
    const picture = { id: 's-1', run_id: 'run-removed', kind: 'image', status: 'ready', title: 'Salt on glass', media_key: 'image:i-1.png', rating: null, note: null };
    mount({ sketchesByRun: new Map([['run-removed', [picture]]]) });
    expect(screen.queryByText(/no longer available/)).toBeNull();
    expect(screen.getByText('Project deleted')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Salt on glass' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Like Salt on glass' })).toBeInTheDocument();
  });

  it.each([
    ['auto', 10, 42.4, 'Length: 42 seconds, chosen by the Creative Director'],
    ['manual', 10, 10.04, 'Length: 10 seconds'],
    ['manual', 60, 15.1, 'Length: 15 seconds. You set 60, but the renderer made a shorter clip.'],
  ])('says how long the finished video plays (%s, %s set)', (durationMode, targetDurationSeconds, durationSeconds, text) => {
    mount({ projectsById: new Map([['cd-done', {
      id: 'cd-done', status: 'complete', targetDurationSeconds, directive: { constraints: { generation: { durationMode } } },
      plan: { steps: [{ toolName: 'media_enqueueVideoJob', status: 'done', result: { jobId: 'job-1', durationSeconds } }] },
    }]]) });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('says why a run stopped or lacks its music, and nothing about a run that goes on', () => {
    const states = [['paused', 'The provider has no quota left.'], ['failed', 'The render queue is down.'], ['complete', 'The video was made, but its music could not be added: no track'], ['rendering', 'An old reason']];
    mount({
      runs: states.map(([status]) => ({ id: `run-${status}`, ranAt: now, status: 'started', projectId: `cd-${status}` })),
      projectsById: new Map(states.map(([status, failureReason]) => [`cd-${status}`, { id: `cd-${status}`, status, failureReason }])),
    });
    for (const [, reason] of states.slice(0, 3)) expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText('An old reason')).toBeNull();
  });

  it('names the engine of a finished track and says when it is shorter than the length that was set', () => {
    mount({ projectsById: new Map([['cd-done', {
      id: 'cd-done', status: 'complete', targetDurationSeconds: 180, directive: { constraints: { targetAbility: 'music', generation: {} } },
      musicBed: { filename: 'example.wav', engine: 'musicgen', modelId: 'example-model', durationSec: 30 },
    }]]) });
    expect(screen.getByText('Length: 30 seconds. You set 180, but the music engine made a shorter track.')).toBeInTheDocument();
    expect(screen.getByText('Music rendered with musicgen · example-model')).toBeInTheDocument();
  });

  it('shows Loading… and no removed grouping while projects load', () => {
    mount({ projectsLoading: true, projectsById: new Map() });
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0);
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('shows Unavailable and keeps runs out of removed grouping when project hydration failed', () => {
    mount({ projectsLoading: false, projectsById: new Map(), projectsError: new Error('offline'), projectsReady: false });
    expect(screen.getAllByText('Unavailable')).toHaveLength(3);
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText('Project deleted')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('keeps a surviving single cached sketch visible when a project refresh fails', () => {
    const picture = { id: 's-1', run_id: 'run-removed', kind: 'image', status: 'ready', title: 'Salt on glass', media_key: 'image:i-1.png', rating: null, note: null };
    mount({
      projectsById,
      projectsLoading: false,
      projectsError: new Error('refresh offline'),
      projectsReady: false,
      sketchesByRun: new Map([['run-removed', [picture]]]),
    });
    expect(screen.getByRole('button', { name: 'Open Salt on glass' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Like Salt on glass' })).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText('Project deleted')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('shows Unavailable instead of Render removed and avoids removed grouping when sketch loading failed', () => {
    mount({ sketchesByRun: null, sketchesError: new Error('sketches offline') });
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('shows Loading… instead of Render removed and avoids removed grouping while sketches load or retry', () => {
    mount({ sketchesByRun: null, sketchesLoading: true, sketchesError: null, sketchesReady: false });
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText('Render removed')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('shows Sketches unavailable instead of Loading sketches… when a sketch-set read failed', () => {
    render(
      <MemoryRouter>
        <RenderHistory
          runs={[{ id: 'run-set', ranAt: now, status: 'completed', projectId: null, sketchIds: ['s-1', 's-2'] }]}
          feedback={[]}
          projectsById={new Map()}
          projectsLoading={false}
          sketchesByRun={null}
          sketchesLoading={false}
          sketchesError={new Error('sketches offline')}
          onRate={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('Sketches unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Loading sketches…')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show 2 sketches/i })).toBeNull();
  });
});

it('links directly to the native editor for a commissioned film', () => {
  render(<MemoryRouter>
    <RenderHistory feedback={[]} projectsLoading={false} runs={[{ id: 'run-1', ranAt: new Date().toISOString(), status: 'started', projectId: 'cd-1' }]}
      projectsById={new Map([['cd-1', { id: 'cd-1', status: 'complete', commissionOutput: { kind: 'film', id: 'wr-work-1', ready: true } }]])} />
  </MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Open Film project' })).toHaveAttribute('href', '/film/wr-work-1');
});

describe('RenderHistory series run', () => {
  const mount = (status) => render(
    <MemoryRouter>
      <RenderHistory
        runs={[{ id: 'run-series', ranAt: new Date().toISOString(), status: 'started', projectId: 'cd-series', note: 'The universe no longer exists.' }]}
        feedback={[]} projectsLoading={false}
        projectsById={new Map([['cd-series', {
          id: 'cd-series', status, directive: { constraints: { targetAbility: 'series' } },
          plan: { steps: [{ stepId: 'a', toolName: 'pipeline_createSeries', status: 'done', result: { id: 'ser-1' } }] },
        }]])}
      />
    </MemoryRouter>,
  );

  it('opens the series of a finished run, and says what the run went without', () => {
    mount('complete');
    expect(screen.getByRole('link', { name: 'Open series' })).toHaveAttribute('href', '/pipeline/series/ser-1');
    expect(screen.queryByText('project preview')).not.toBeInTheDocument();
    expect(screen.getByText('The universe no longer exists.')).toBeInTheDocument();
  });

  it('keeps the project preview while the series is being made', () => {
    mount('rendering');
    expect(screen.queryByRole('link', { name: 'Open series' })).not.toBeInTheDocument();
    expect(screen.getByText('project preview')).toBeInTheDocument();
  });
});

describe('RenderHistory sketch sets', () => {
  const run = { id: 'run-set', ranAt: new Date().toISOString(), status: 'completed', projectId: null, sketchIds: ['s-image', 's-text', 's-late', 's-bad'] };
  const sketch = (id, kind, status, patch) => ({ id, run_id: run.id, kind, status, title: `Title ${id}`, premise: `Premise ${id}`, ...patch });
  const sketches = [
    sketch('s-bad', 'image', 'failed', { failure_reason: 'The queue refused it', source: 'commission', source_name: 'Daily sketches' }),
    sketch('s-late', 'clip', 'queued'),
    sketch('s-text', 'text', 'ready', { excerpt: 'The dog came back wearing it.' }),
    sketch('s-image', 'image', 'ready', { media_key: 'image:pier.png', rating: 'good', note: 'The rust.', rated_at: 'now' }),
  ];
  const mount = (props) => render(
    <MemoryRouter>
      <RenderHistory runs={[run]} feedback={[]} projectsById={new Map()} projectsLoading={false} onRate={vi.fn()} {...props} />
    </MemoryRouter>,
  );

  it('shows every idea of the set in its own order and rates one of them', async () => {
    const onRateSketch = vi.fn(async () => {});
    mount({ runs: [{ ...run, reason: 'The model wrote 4 of 5 sketches.' }], sketchesByRun: new Map([[run.id, sketches]]), onRateSketch });
    expect(screen.getByText('The model wrote 4 of 5 sketches.')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 4 }).map((el) => el.textContent)).toEqual(['Title s-image', 'Title s-text', 'Title s-late', 'Title s-bad']);
    expect(screen.getByText('The dog came back wearing it.')).toBeInTheDocument();
    expect(screen.getByText('Waiting to render…')).toBeInTheDocument();
    expect(screen.getByText('The queue refused it')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Open to try again/ }).map((el) => el.getAttribute('href'))).toEqual(['/creative-commission?sketch=s-bad']);
    expect(screen.getByRole('button', { name: 'Like Title s-image' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Like Title s-late' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dislike Title s-text' }));
    await waitFor(() => expect(onRateSketch).toHaveBeenCalledWith('s-text', 'down', '', undefined));
  });

  it('does not display deleted sketches or offer to reload their original IDs', () => {
    mount({ sketchesByRun: new Map([[run.id, sketches.map(row => row.id === 's-text' ? { id: row.id, status: 'deleted', run_id: run.id } : row)]]) });
    expect(screen.queryByText('Title s-text')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show.*sketches/ })).not.toBeInTheDocument();
  });

  it('plays a tune in place, from the new set and from a run before sets existed', () => {
    const tune = sketch('s-text', 'synth', 'ready', { media_key: 'track:track-1', audio_filename: 'slow bell.wav' });
    const old = { id: 'run-old', ranAt: '2026-01-01T09:00:00.000Z', status: 'completed', projectId: null, synthTrackId: 'track-old' };
    mount({ runs: [old, run], sketchesByRun: new Map([[run.id, [tune]]]) });
    expect(screen.getByLabelText('Title s-text')).toHaveAttribute('src', '/data/music/slow%20bell.wav');
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(expect.arrayContaining(['/music/daw/track/track-1', '/music/daw/track/track-old']));
  });

  it('links what a sketch started from and offers a liked mashup as a mood board', async () => {
    const mashup = { type: 'mashup', refs: [{ kind: 'mood-board', id: 'mb-1', label: 'Kiln' }, { kind: 'mood-board', id: 'mb-2', label: 'Harbour' }] };
    const idea = { type: 'idea', refs: [{ kind: 'catalog.ingredient', id: 'idea-1', label: 'Glass orchard' }] };
    mount({ sketchesByRun: new Map([[run.id, sketches.map((row) => ({ ...row, seed: { 's-image': mashup, 's-text': idea }[row.id] ?? null }))]]) });
    expect(screen.getByRole('link', { name: 'Kiln' })).toHaveAttribute('href', '/mood-boards/mb-1');
    expect(screen.getByRole('link', { name: 'Glass orchard' })).toHaveAttribute('href', '/catalog/idea/idea-1');
    fireEvent.click(screen.getByRole('button', { name: 'Combine the two boards' }));
    expect(await screen.findByLabelText('First board')).toHaveValue('mb-1');
    expect(screen.getByLabelText('Second board')).toHaveValue('mb-2');
    expect(screen.getByLabelText('New board name')).toHaveValue('Kiln and Harbour');
  });

  it('loads a run older than the page list on request', async () => {
    const onSketchesLoaded = vi.fn();
    api.listSketches.mockResolvedValue(sketches);
    mount({ sketchesByRun: new Map(), onSketchesLoaded });
    fireEvent.click(screen.getByRole('button', { name: 'Show 4 sketches' }));
    await waitFor(() => expect(onSketchesLoaded).toHaveBeenCalledWith(sketches));
    expect(api.listSketches).toHaveBeenCalledWith({ source: 'commission', runId: 'run-set', status: 'queued,running,ready,failed,kept,parked,superseded,deleted', limit: 100 }, { silent: true });
  });

  it('offers the rest of a set that the page read only a part of', async () => {
    api.listSketches.mockResolvedValue(sketches);
    function Page() {
      const [rows, setRows] = useState(sketches.slice(0, 2));
      return <RenderHistory runs={[run]} feedback={[]} projectsById={new Map()} projectsLoading={false} onRate={vi.fn()} sketchesByRun={new Map([[run.id, rows]])} onSketchesLoaded={setRows} />;
    }
    render(<MemoryRouter><Page /></MemoryRouter>);
    expect(screen.getAllByRole('heading', { level: 4 })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 4 sketches' }));
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 4 })).toHaveLength(4));
    expect(screen.queryByRole('button', { name: 'Show all 4 sketches' })).toBeNull();
  });
});

it('takes the reaction to a run back with a second press, but first saves an unsaved note', async () => {
  const onRate = vi.fn(async () => {});
  render(
    <MemoryRouter>
      <RenderHistory runs={[{ id: 'run-1', ranAt: new Date().toISOString(), status: 'started', projectId: 'cd-1' }]}
        feedback={[{ runId: 'run-1', rating: 'up', note: '', tags: [] }]}
        projectsById={new Map([['cd-1', { id: 'cd-1', status: 'rendering' }]])} projectsLoading={false} onRate={onRate} />
    </MemoryRouter>,
  );
  const like = screen.getByRole('button', { name: 'Like this result' });
  fireEvent.click(like);
  await waitFor(() => expect(onRate).toHaveBeenLastCalledWith('run-1', null, '', undefined));
  await waitFor(() => expect(like).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Feedback note for run run-1'), { target: { value: 'Too dark' } });
  fireEvent.click(like);
  await waitFor(() => expect(onRate).toHaveBeenLastCalledWith('run-1', 'up', 'Too dark', undefined));
});
