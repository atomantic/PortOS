import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BlenderModelsPanel from './BlenderModelsPanel.jsx';
import { FilmApiContext } from './FilmApiContext.jsx';
import { MemoryRouter } from '../../../lib/router/index.js';
import { listBlenderModelSummaries } from '../../../services/apiBlenderModels.js';

vi.mock('../../ui/Toast');
vi.mock('../../../services/apiImageTo3d.js', () => ({
  listImageTo3dModelSummaries: vi.fn(async () => [{ id: 'a', name: 'Robot Dog', status: 'ready' }, { id: 'b', name: 'Draft', status: 'draft' }]),
}));
vi.mock('../../../services/apiThreejsModels.js', () => ({
  listThreejsModelSummaries: vi.fn(async () => [{ id: 't', name: 'Lamp', hasSpec: true }]),
}));

vi.mock('../../../services/apiBlenderModels.js', () => ({
  listBlenderModelSummaries: vi.fn(async () => ({ models: [] })),
}));

const renderPanel = (api, onChanged = vi.fn()) => {
  render(<MemoryRouter><FilmApiContext value={api}><BlenderModelsPanel projectId="p1" onChanged={onChanged} /></FilmApiContext></MemoryRouter>);
  return onChanged;
};

const emptyFilmApi = () => ({
  listMusicVideoBlenderModels: vi.fn(async () => ({ models: [] })),
  listMusicVideoBlenderCatalogModels: vi.fn(async () => ({ items: [] })),
  addMusicVideoBlenderModel: vi.fn(async () => ({ snippet: 'models.load(ctx, "prop")' })),
});

describe('BlenderModelsPanel', () => {
  it('adds a published Blender model, links an unpublished one to its page and filters by name', async () => {
    listBlenderModelSummaries.mockResolvedValueOnce({ models: [
      { id: 'bm-1', name: 'Brass Key', status: 'building', publishedBuildId: 'build-1' },
      { id: 'bm-2', name: 'Rough Chair', status: 'draft' },
    ] });
    const api = emptyFilmApi();
    renderPanel(api);
    await userEvent.click(screen.getByRole('button', { name: /Add 3D model/ }));
    const chair = (await screen.findByText(/Rough Chair/)).closest('li');
    expect(within(chair).getByRole('link', { name: 'Publish it first' })).toHaveAttribute('href', '/3d/blender/bm-2');
    expect(within(chair).getByRole('button', { name: 'Unavailable' })).toBeDisabled();

    await userEvent.type(screen.getByLabelText('Filter by name'), 'brass');
    const rows = within(screen.getByRole('list', { name: 'Library models' })).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Brass Key · Blender model');

    await userEvent.click(within(rows[0]).getByRole('button', { name: 'Add' }));
    expect(api.addMusicVideoBlenderModel).toHaveBeenCalledWith('p1', { kind: 'blender-model', id: 'bm-1' }, { silent: true });
  });

  it('keeps the other libraries and names Blender models when that list fails', async () => {
    listBlenderModelSummaries.mockRejectedValueOnce(new Error('unreadable'));
    renderPanel(emptyFilmApi());
    await userEvent.click(screen.getByRole('button', { name: /Add 3D model/ }));
    expect(await screen.findByText(/Robot Dog/)).toBeTruthy();
    expect(screen.getByText(/Lamp/)).toBeTruthy();
    expect(screen.getByText('Blender models could not be loaded.')).toBeTruthy();
  });

  it('lists only finished library models, adds one and shows the load snippet', async () => {
    const api = {
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [] })),
      listMusicVideoBlenderCatalogModels: vi.fn(async () => ({ items: [] })),
      addMusicVideoBlenderModel: vi.fn(async () => ({ snippet: 'models.load(ctx, "robot-dog")' })),
      updateMusicVideoBlenderModel: vi.fn(),
    };
    const onChanged = renderPanel(api);
    await userEvent.click(screen.getByRole('button', { name: /Add 3D model/ }));
    expect(await screen.findByText(/Robot Dog/)).toBeTruthy();
    expect(screen.queryByText(/Draft/)).toBeNull();
    expect(screen.getByText(/Lamp/)).toBeTruthy();
    await userEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    expect(api.addMusicVideoBlenderModel).toHaveBeenCalledWith('p1', { kind: 'image-to-3d', id: 'a' }, { silent: true });
    expect(await screen.findByLabelText('Snippet to load the model')).toHaveTextContent('robot-dog');
    expect(onChanged).toHaveBeenCalled();
  });

  it('lists exact Cast attachments and saved avatars and posts the selected byte identity without losing other libraries', async () => {
    const api = {
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [] })),
      listMusicVideoBlenderCatalogModels: vi.fn(async () => ({ items: [
        { kind: 'catalog-model', id: 'cast-1', mediaKey: 'one.glb', name: 'Example cast', detail: 'Cast GLB · one.glb', available: true, sha256: 'a'.repeat(64) },
        { kind: 'catalog-model', id: 'cast-1', mediaKey: 'two.glb', name: 'Example cast', detail: 'Cast GLB · two.glb', available: true, sha256: 'b'.repeat(64) },
        { kind: 'humanoid-avatar', id: 'avatar-1', name: 'Saved rig', detail: 'Saved humanoid GLB', available: false },
      ], errors: ['Some saved avatars could not be loaded.'] })),
      addMusicVideoBlenderModel: vi.fn(async () => ({ snippet: 'models.load(ctx, "example-cast")' })),
    };
    renderPanel(api);
    await userEvent.click(screen.getByRole('button', { name: /Add 3D model/ }));
    const selected = await screen.findByText(/two.glb/);
    expect(screen.getByText(/Robot Dog/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unavailable' })).toBeDisabled();
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('Some saved avatars could not be loaded.');
    await userEvent.click(selected.closest('li').querySelector('button'));
    expect(api.addMusicVideoBlenderModel).toHaveBeenCalledWith('p1', { kind: 'catalog-model', id: 'cast-1', mediaKey: 'two.glb', expectedSha256: 'b'.repeat(64) }, { silent: true });
  });

  it('offers Update copy only for a copy whose source changed, and updates on request', async () => {
    const api = {
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [{ slug: 'old', updateAvailable: true }, { slug: 'same', updateAvailable: false }] })),
      addMusicVideoBlenderModel: vi.fn(),
      updateMusicVideoBlenderModel: vi.fn(async () => ({ snippet: 's' })),
    };
    renderPanel(api);
    const update = await screen.findByRole('button', { name: /Update copy/ });
    expect(screen.getAllByRole('button', { name: /Update copy/ })).toHaveLength(1);
    await userEvent.click(update);
    await waitFor(() => expect(api.updateMusicVideoBlenderModel).toHaveBeenCalledWith('p1', 'old', { silent: true }));
  });

  it('prints why a library model or a copy\'s source cannot be used', async () => {
    const api = {
      ...emptyFilmApi(),
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [
        { slug: 'gone', sourceProblem: 'missing', sourceProblemMessage: 'The model file is not available on this machine' },
        { slug: 'bad', sourceProblem: 'invalid', sourceProblemMessage: 'Export an uncompressed GLB.' },
      ] })),
      listMusicVideoBlenderCatalogModels: vi.fn(async () => ({ items: [
        { kind: 'humanoid-avatar', id: 'x', name: 'Saved rig', detail: 'Saved humanoid GLB', available: false, unavailableReason: 'That model is too large to copy into a film' },
      ] })),
    };
    renderPanel(api);
    expect(await screen.findByText(/source missing: The model file is not available/)).toBeTruthy();
    expect(screen.getByText(/source cannot be used: Export an uncompressed GLB/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Add 3D model/ }));
    expect(await screen.findByText('That model is too large to copy into a film')).toBeTruthy();
  });

  it('reports a failed model list with Retry instead of showing an empty film', async () => {
    const api = {
      listMusicVideoBlenderModels: vi.fn()
        .mockRejectedValueOnce(new Error('models unreadable'))
        .mockResolvedValueOnce({ models: [{ slug: 'robot-dog', updateAvailable: false }] }),
    };
    renderPanel(api);
    expect(await screen.findByRole('alert')).toHaveTextContent(/models unreadable/);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('robot-dog')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
