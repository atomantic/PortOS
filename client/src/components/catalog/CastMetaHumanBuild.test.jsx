import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiCatalog', () => ({ startCatalogMetaHumanBuild: vi.fn() }));
vi.mock('../../services/apiHumanoidAvatars.js', () => ({ listHumanoidAvatars: vi.fn() }));
vi.mock('../../services/apiCodeAnimation.js', () => ({ getAgentBlender: vi.fn(), checkAgentBlender: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
const pick = vi.hoisted(() => ({ provider: 'codex-example' }));
vi.mock('../../hooks/useRunWithPicker', () => ({ default: () => ({
  providers: [{ id: 'codex-example' }], selectorProps: {}, loading: false, error: null, pin: { provider: pick.provider },
}) }));
vi.mock('../ProviderModelSelector', () => ({ default: () => <div>Agent picker</div> }));
import toast from '../ui/Toast';
import { startCatalogMetaHumanBuild } from '../../services/apiCatalog';
import { listHumanoidAvatars } from '../../services/apiHumanoidAvatars.js';
import { checkAgentBlender, getAgentBlender } from '../../services/apiCodeAnimation.js';
import CastMetaHumanBuild from './CastMetaHumanBuild';

const incompatible = { status: 'incompatible', summary: 'Blender 5.2.3 works on this computer but crashed at startup (SIGSEGV, exit 139). This is an execution-context incompatibility, not a broken Blender install.' };
const media = [{ mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } }];
const ui = () => <MemoryRouter><CastMetaHumanBuild record={{ id: 'cast-example' }} media={media} missingMedia={new Set()} /></MemoryRouter>;
const open = () => {
  const view = render(ui());
  fireEvent.click(screen.getByRole('button', { name: 'Create MetaHuman with agent' }));
  return view;
};

beforeEach(() => {
  vi.clearAllMocks();
  pick.provider = 'codex-example';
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
