import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiCatalog', () => ({ startCatalogMetaHumanBuild: vi.fn() }));
vi.mock('../../services/apiHumanoidAvatars.js', () => ({ listHumanoidAvatars: vi.fn() }));
vi.mock('../../services/apiCodeAnimation.js', () => ({ getAgentBlender: vi.fn(), checkAgentBlender: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
const pick = vi.hoisted(() => ({
  provider: 'codex-example',
  providers: [{ id: 'codex-example' }],
  lastSeed: null,
  lastPreselectDefaults: true,
  onProviderChange: vi.fn(),
  onModelChange: vi.fn(),
  onEffortChange: vi.fn(),
  setSelectedProviderId: vi.fn(),
  setSelectedModel: vi.fn(),
  setEffort: vi.fn(),
}));
vi.mock('../../hooks/useRunWithPicker', () => ({ default: (opts = {}) => {
  pick.lastSeed = opts.seed ?? null;
  pick.lastPreselectDefaults = opts.preselectDefaults ?? true;
  return {
    providers: pick.providers,
    selectedProviderId: pick.provider,
    selectedModel: '',
    effort: '',
    selectorProps: {
      onProviderChange: pick.onProviderChange,
      onModelChange: pick.onModelChange,
      onEffortChange: pick.onEffortChange,
    },
    loading: false,
    error: null,
    pin: { provider: pick.provider },
    setSelectedProviderId: pick.setSelectedProviderId,
    setSelectedModel: pick.setSelectedModel,
    setEffort: pick.setEffort,
  };
} }));
vi.mock('../ProviderModelSelector', () => ({ default: ({ onProviderChange, onModelChange, onEffortChange }) => (
  <div>
    Agent picker
    <button type="button" onClick={() => onProviderChange?.('claude-example')}>Pick claude</button>
    <button type="button" onClick={() => onModelChange?.('claude-sonnet')}>Pick model</button>
    <button type="button" onClick={() => onEffortChange?.('high')}>Pick effort</button>
  </div>
) }));
import toast from '../ui/Toast';
import { startCatalogMetaHumanBuild } from '../../services/apiCatalog';
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars.js';
import { checkAgentBlender, getAgentBlender } from '../../services/apiCodeAnimation.js';
import CastMetaHumanBuild, { resetMetaHumanBuildQueueStore } from './CastMetaHumanBuild';

const incompatible = { status: 'incompatible', summary: 'Blender 5.2.3 works on this computer but crashed at startup (SIGSEGV, exit 139). This is an execution-context incompatibility, not a broken Blender install.' };
const media = [{ mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } }];
const ui = (props = {}) => <MemoryRouter><CastMetaHumanBuild record={{ id: 'cast-example' }} media={media} missingMedia={new Set()} {...props} /></MemoryRouter>;
const open = (props = {}) => {
  const view = render(ui(props));
  fireEvent.click(screen.getByRole('button', { name: props.refinement ? 'Refine with agent' : 'Create MetaHuman with agent' }));
  return view;
};

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  resetMetaHumanBuildQueueStore();
  pick.provider = 'codex-example';
  pick.providers = [{ id: 'codex-example' }];
  pick.lastSeed = null;
  pick.lastPreselectDefaults = true;
  listHumanoidAvatars.mockResolvedValue({ avatars: [{ id: 'avatar-base', spec: { name: 'Base' }, build: { backend: 'metahuman', voiceLipSyncReady: true, mappedJointCount: 17 } }] });
  getAgentBlender.mockResolvedValue({ readiness: null });
  startCatalogMetaHumanBuild.mockResolvedValue({ taskId: 'task-example' });
});

it('shows that the picked agent cannot start a healthy Blender, and still queues the job', async () => {
  getAgentBlender.mockResolvedValue({ readiness: incompatible });
  open();
  expect(await screen.findByText(incompatible.summary)).toBeInTheDocument();
  expect(screen.getByText(/can still work on the GLB/)).toBeInTheDocument();
  expect(getAgentBlender).toHaveBeenCalledWith('codex-example', expect.anything());
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());
  expect(checkAgentBlender).not.toHaveBeenCalled();
});

it('runs Blender only when asked, and shows an answer only for the agent it was about', async () => {
  const pending = Promise.withResolvers();
  checkAgentBlender.mockReturnValueOnce(pending.promise);
  const view = open();
  expect(await screen.findByText(/has not been checked for this agent/)).toBeInTheDocument();
  expect(checkAgentBlender).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check Blender' }));
  expect(checkAgentBlender).toHaveBeenCalledWith('codex-example', { silent: true });
  pick.provider = 'claude-example';
  view.rerender(ui());
  await waitFor(() => expect(getAgentBlender).toHaveBeenLastCalledWith('claude-example', expect.anything()));
  pending.resolve({ readiness: incompatible });
  await pending.promise;
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check Blender' })).toBeEnabled());
  expect(screen.queryByText(incompatible.summary)).toBeNull();

  checkAgentBlender.mockResolvedValueOnce({ readiness: { status: 'ready', summary: 'Blender 5.3.0 starts in claude (no sandbox).' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check Blender' }));
  expect(await screen.findByText('Blender 5.3.0 starts in claude (no sandbox).')).toBeInTheDocument();
  expect(screen.queryByText(/can still work on the GLB/)).toBeNull();
  checkAgentBlender.mockRejectedValueOnce(new Error('Example failure'));
  fireEvent.click(screen.getByRole('button', { name: 'Check Blender again' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Example failure'));
});

it('shows inline guidance when voice-ready bases exist but none is selected, and when zero process providers are enabled', async () => {
  pick.providers = [];
  open();
  expect(await screen.findByText(/Select a voice-ready base MetaHuman above before queueing/)).toBeInTheDocument();
  expect(screen.getByText(/No enabled local process provider available/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'AI Providers' })).toHaveAttribute('href', '/ai/presets');
  expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
  expect(getAgentBlender).not.toHaveBeenCalled();
});

it('persists unsent drafts across collapse/reopen and remount, isolates by Cast and mode, and clears on queue or reset', async () => {
  const longDirection = 'A'.repeat(2000);
  const view = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Likeness target'), { target: { value: 'production' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: longDirection } });
  fireEvent.click(screen.getByRole('button', { name: 'Pick claude' }));
  fireEvent.click(screen.getByRole('button', { name: 'Pick model' }));
  fireEvent.click(screen.getByRole('button', { name: 'Pick effort' }));

  // Collapse and reopen: draft is restored.
  fireEvent.click(screen.getByRole('button', { name: 'Hide modeling settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  expect(await screen.findByLabelText('Base MetaHuman')).toHaveValue('avatar-base');
  expect(screen.getByLabelText('Likeness target')).toHaveValue('production');
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue(longDirection);
  expect(pick.lastSeed).toEqual({ provider: 'claude-example', model: 'claude-sonnet', effort: 'high' });

  // Unmount and remount (simulating page reload): draft is still restored.
  view.unmount();
  const reloaded = open();
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue(longDirection);

  // Another Cast does not see this draft.
  reloaded.unmount();
  const otherCast = open({ record: { id: 'cast-other' } });
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue('');
  expect(screen.getByLabelText('Base MetaHuman')).toHaveValue('');
  otherCast.unmount();

  // Explicit reset clears the stored draft.
  const resetView = open();
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue(longDirection);
  fireEvent.click(screen.getByRole('button', { name: 'Reset draft' }));
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('');
  expect(screen.getByLabelText('Base MetaHuman')).toHaveValue('');
  expect(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).toBeNull();

  // Queuing successfully also clears the stored draft.
  fireEvent.change(screen.getByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Queue and clear me' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('');
  expect(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).toBeNull();
  resetView.unmount();
});

it('handles unavailable sessionStorage safely without crashing', async () => {
  const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  try {
    open();
    fireEvent.change(await screen.findByLabelText('Modeling direction (optional)'), { target: { value: 'Still works in memory' } });
    expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Still works in memory');
  } finally {
    getSpy.mockRestore();
    setSpy.mockRestore();
  }
});

it('binds a 409 CAST_METAHUMAN_BUILD_ACTIVE response to the active run banner immediately and keeps the unsent draft', async () => {
  const conflict = Object.assign(
    new Error('A modeling task for this Cast is already queued or running. Open it in Chief of Staff.'),
    { status: 409, code: 'CAST_METAHUMAN_BUILD_ACTIVE', context: { taskId: 'task-existing-409', status: 'blocked' } },
  );
  startCatalogMetaHumanBuild.mockRejectedValueOnce(conflict);
  const onActiveBuild = vi.fn();

  open({ onActiveBuild });
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Keep this unsent draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));

  await waitFor(() => expect(onActiveBuild).toHaveBeenCalledWith({
    taskId: 'task-existing-409',
    runId: null,
    status: 'blocked',
  }));
  // Draft is preserved because the request was not queued.
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Keep this unsent draft');
});

it('renders a persistent active run banner even when collapsed and blocks queueing while active', async () => {
  const activeBuild = { taskId: 'task-active-1', runId: 'run-1', status: 'blocked' };
  const view = render(ui({ activeBuild }));
  const status = screen.getByRole('status');
  expect(status).toHaveTextContent(/Modeling agent blocked \(blocked\)/);
  expect(screen.getByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-active-1&source=user');

  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
  expect(screen.getByText(/already active for this Cast/)).toBeInTheDocument();
  view.unmount();
});

it('retains the queuing gate across collapse/reopen and preserves a newer unsent draft when a late POST succeeds', async () => {
  const pending = Promise.withResolvers();
  startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);

  const view = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'First request' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

  // Collapse and reopen while the first POST is still pending.
  fireEvent.click(screen.getByRole('button', { name: 'Hide modeling settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));

  const reopenedDirection = await screen.findByLabelText('Modeling direction (optional)');
  expect(reopenedDirection).toHaveValue('First request');
  expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
  expect(screen.getByText(/Queueing a modeling task for this Cast/)).toBeInTheDocument();

  // Submitting again while pending is blocked.
  fireEvent.submit(reopenedDirection.closest('form'));
  expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce();

  // Edit the restored direction to a newer unsent draft while the first POST is in flight.
  fireEvent.change(reopenedDirection, { target: { value: 'Newer unsent draft' } });
  expect(JSON.parse(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).direction).toBe('Newer unsent draft');

  // Resolve the first POST successfully: the newer unsent draft must NOT be deleted.
  await act(async () => {
    pending.resolve({ taskId: 'task-first-late' });
    await pending.promise;
  });
  expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-first-late&source=user');
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Newer unsent draft');
  expect(JSON.parse(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).direction).toBe('Newer unsent draft');

  // Collapse and reopen again: the newer unsent draft is still intact.
  fireEvent.click(screen.getByRole('button', { name: 'Hide modeling settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue('Newer unsent draft');
  view.unmount();
});

it('clears the submitted snapshot when a deferred POST resolves after collapse/reopen with no newer edits, or while collapsed', async () => {
  const firstPending = Promise.withResolvers();
  startCatalogMetaHumanBuild.mockReturnValueOnce(firstPending.promise);

  const view = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Unchanged request' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

  // Collapse and reopen without editing, then resolve.
  fireEvent.click(screen.getByRole('button', { name: 'Hide modeling settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue('Unchanged request');

  await act(async () => {
    firstPending.resolve({ taskId: 'task-unchanged' });
    await firstPending.promise;
  });
  await waitFor(() => expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue(''));
  expect(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).toBeNull();
  view.unmount();

  // Resolve while collapsed: banner still appears and draft is cleared on reopen.
  const secondPending = Promise.withResolvers();
  startCatalogMetaHumanBuild.mockReturnValueOnce(secondPending.promise);
  const collapsedView = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Collapsed request' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'Hide modeling settings' }));

  await act(async () => {
    secondPending.resolve({ taskId: 'task-collapsed' });
    await secondPending.promise;
  });
  expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-collapsed&source=user');
  expect(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  expect(await screen.findByLabelText('Modeling direction (optional)')).toHaveValue('');
  collapsedView.unmount();
});

it('retains pending admission across full standalone component unmount/remount and preserves newer edits on late resolve', async () => {
  const pending = Promise.withResolvers();
  startCatalogMetaHumanBuild.mockReturnValueOnce(pending.promise);

  const firstMount = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Standalone first draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));
  await waitFor(() => expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce());

  // Unmount the entire standalone CastMetaHumanBuild while POST is still pending.
  firstMount.unmount();

  // Remount standalone CastMetaHumanBuild for the same Cast.
  const secondMount = open();
  const direction = await screen.findByLabelText('Modeling direction (optional)');
  expect(direction).toHaveValue('Standalone first draft');
  expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
  expect(screen.getByText(/Queueing a modeling task for this Cast/)).toBeInTheDocument();

  // Duplicate submission is blocked on the remounted instance.
  fireEvent.submit(direction.closest('form'));
  expect(startCatalogMetaHumanBuild).toHaveBeenCalledOnce();

  // Edit the restored draft before the original POST resolves.
  fireEvent.change(direction, { target: { value: 'Standalone newer draft' } });

  await act(async () => {
    pending.resolve({ taskId: 'task-standalone-remount' });
    await pending.promise;
  });

  // The remounted instance receives the active task banner and keeps the newer draft.
  expect(await screen.findByRole('link', { name: 'Follow the task' })).toHaveAttribute('href', '/cos/tasks?task=task-standalone-remount&source=user');
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Standalone newer draft');
  expect(JSON.parse(sessionStorage.getItem('portos:cast-metahuman-draft:cast-example:new')).direction).toBe('Standalone newer draft');
  secondMount.unmount();
});

it('shows staging status without a Follow the task link on 409 CAST_METAHUMAN_BUILD_ACTIVE during staging', async () => {
  const conflict = Object.assign(new Error('A modeling task for this Cast is already being prepared. Wait for it to finish queueing.'), {
    status: 409,
    code: 'CAST_METAHUMAN_BUILD_ACTIVE',
    context: { taskId: null, runId: 'run-staging-409', status: 'staging' },
  });
  startCatalogMetaHumanBuild.mockRejectedValueOnce(conflict);

  const view = open();
  fireEvent.change(await screen.findByLabelText('Base MetaHuman'), { target: { value: 'avatar-base' } });
  fireEvent.change(screen.getByLabelText('Modeling direction (optional)'), { target: { value: 'Keep staging draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue MetaHuman modeling' }));

  expect(await screen.findByText(/Preparing modeling workspace \(staging\)/)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Follow the task' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Queue MetaHuman modeling' })).toBeDisabled();
  expect(screen.getByLabelText('Modeling direction (optional)')).toHaveValue('Keep staging draft');
  view.unmount();
});
