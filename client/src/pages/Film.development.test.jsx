import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { devLibrary, draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { getFilmDevelopment, updateFilmDevelopmentFile, uploadFilmDevelopmentFile } from '../services/apiFilmDevelopment.js';
import { createDockPane, createDockSplit } from '../lib/dockLayout.js';

describe('Film Development library', () => {
  const file = (id, overrides) => ({
    id, kind: 'map', title: id, version: 1, status: 'pending', mimeType: 'image/png', updatedAt: '2026-01-02T00:00:00Z',
    versions: [{ version: 1, mimeType: 'image/png', status: 'pending', source: 'upload', createdAt: '2026-01-02T00:00:00Z' }], notes: [],
    links: { draftId: null, shotIds: [] }, ...overrides,
  });

  it('appears in a layout saved before the panel existed', async () => {
    // The Studio layout as saved by an earlier release: no Development tab anywhere.
    const saved = createDockSplit('root', 'row', [
      createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
      createDockSplit('center-col', 'col', [
        createDockPane('center-stage', ['stage', 'script'], 'stage'),
        createDockPane('center-timeline', ['timeline'], 'timeline'),
      ], [0.62, 0.38]),
      createDockSplit('right-col', 'col', [
        createDockPane('right-takes', ['takes', 'blocking', 'effects', 'look'], 'takes'),
        createDockPane('right-cast', ['cast', 'guide'], 'cast'),
      ], [0.6, 0.4]),
    ], [0.21, 0.54, 0.25]);
    localStorage.setItem('portos.dock.film-studio.v1', JSON.stringify({ tree: saved, presetId: null }));
    try {
      getWritersRoomWork.mockResolvedValue(draft);
      open('/film/example/shot/pier');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Development/ }));
      expect(await screen.findByText('Maps, plans, references, comparisons and viewers')).toBeInTheDocument();
    } finally {
      localStorage.removeItem('portos.dock.film-studio.v1');
    }
  });

  it('opens the library by URL, loads later pages and searches beyond 100 files, including removed files', async () => {
    devLibrary.current = { devArtifacts: [
      ...Array.from({ length: 101 }, (_, i) => file('Version-' + (i + 1))),
      file('Earlier plan', { deleted: true }),
    ] };
    try {
      getWritersRoomWork.mockResolvedValue(draft);
      open('/film/example/shot/pier?panel=development');
      await screen.findByRole('tab', { name: /Development/ });
      fireEvent.click(screen.getByRole('button', { name: 'Film workspace layout' }));
      expect(await screen.findByRole('menuitem', { name: 'Development · 101' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Film workspace layout' }));
      expect(await screen.findByText('32 of 101 files')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Load more artifacts' }));
      expect(await screen.findByText('64 of 101 files')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Search artifacts'), { target: { value: 'Version-101' } });
      const preview = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null));
      fireEvent.click(await screen.findByRole('button', { name: /Open Version-101/ }));
      await screen.findByRole('img', { name: 'Version-101 v1' });
      expect(preview).toHaveBeenCalledWith('/api/writers-room/works/example/development/Version-101/file?version=1', { method: 'HEAD' });
      preview.mockRestore();
      expect(await screen.findByLabelText('Artifact title')).toHaveValue('Version-101');
      fireEvent.click(screen.getByRole('button', { name: /Close development file/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
      fireEvent.click(screen.getByRole('button', { name: 'Removed · 1' }));
      updateFilmDevelopmentFile.mockResolvedValueOnce({});
      const restore = await screen.findByRole('button', { name: 'Restore Earlier plan' });
      await act(async () => { fireEvent.click(restore); });
      expect(updateFilmDevelopmentFile).toHaveBeenCalledWith('example', 'Earlier plan', { deleted: false }, { silent: true });
    } finally {
      devLibrary.current = null;
    }
  });

  it('imports a file linked to the shot, filters by shot, flags stale links and warns before a bundle export', async () => {
    devLibrary.current = { workId: 'example', updatedAt: null, devArtifacts: [
      file('Seating', { links: { draftId: null, shotIds: ['pier'] } }),
      file('Continuity', { kind: 'plan', mimeType: 'text/markdown', updatedAt: '2026-01-01T00:00:00Z', links: { draftId: 'wr-draft-gone', shotIds: ['gone'] } }),
    ] };
    uploadFilmDevelopmentFile.mockImplementation(async (_workId, _upload, fields) => {
      const artifact = file(fields.title, { kind: fields.kind, updatedAt: '2026-01-03T00:00:00Z', links: { draftId: null, shotIds: fields.shotIds || [] } });
      devLibrary.current = { ...devLibrary.current, updatedAt: artifact.updatedAt, devArtifacts: [artifact, ...devLibrary.current.devArtifacts] };
      return { library: await getFilmDevelopment(_workId, { query: { view: 'summary' } }), artifact };
    });
    try {
      getWritersRoomWork.mockResolvedValue(draft);
      const saves = saveWritersRoomDraft.mock.calls.length;
      open('/film/example/shot/pier');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Development/ }));

      // Links that no longer resolve stay visible as such.
      expect(await screen.findByText('Shot gone · not in script')).toBeInTheDocument();
      expect(screen.getByText('Missing revision')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Shot pier · 1' }));
      expect(await screen.findByRole('button', { name: /Open Seating/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Open Continuity/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'All · 2' }));
      expect(await screen.findByRole('button', { name: /Open Continuity/ })).toBeInTheDocument();

      fireEvent.click(screen.getByText('Import', { selector: 'summary' }));
      const wardrobe = new File(['fictional'], 'wardrobe.jpg', { type: 'image/jpeg' });
      fireEvent.change(screen.getByLabelText('Kind of file to import'), { target: { value: 'reference' } });
      fireEvent.change(screen.getByLabelText('Import development file'), { target: { files: [wardrobe] } });
      await waitFor(() => expect(uploadFilmDevelopmentFile).toHaveBeenCalledWith('example', wardrobe, { kind: 'reference', title: 'wardrobe', shotIds: ['pier'] }, { silent: true }));
      expect(await screen.findByRole('button', { name: /Open wardrobe/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Shot pier · 2' })).toBeInTheDocument();
      // The screenplay is not saved or changed by managing files.
      expect(saveWritersRoomDraft.mock.calls).toHaveLength(saves);
      expect(screen.getByText('A boat drifts.')).toBeInTheDocument();

      fireEvent.click(screen.getByText('Export bundle', { selector: 'summary' }));
      expect(screen.getByText(/3 Development files stay on this machine and are not included/)).toBeInTheDocument();
    } finally {
      devLibrary.current = null;
    }
  });
});

