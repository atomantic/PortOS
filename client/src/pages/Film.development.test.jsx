import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { allDraftsLink, boatLine, devLibrary, draft, exportBundleSummary, open, openFilm, openPanel, workspaceLayoutButton } from '../test/filmPageMocks.jsx';
import { saveWritersRoomDraft } from '../services/apiWritersRoom.js';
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
        createDockPane('right-takes', ['inspector'], 'inspector'),
        createDockPane('right-cast', ['cast', 'guide'], 'cast'),
      ], [0.6, 0.4]),
    ], [0.21, 0.54, 0.25]);
    localStorage.setItem('portos.dock.film-studio.v2', JSON.stringify({ tree: saved, presetId: null }));
    try {
      await openFilm(draft, '/film/example/shot/pier');
      openPanel('development');
      expect(await screen.findByText('Maps, plans, references, comparisons and viewers')).toBeInTheDocument();
    } finally {
      localStorage.removeItem('portos.dock.film-studio.v2');
    }
  });

  it('migrates a seeded non-default v1 layout once while preserving unaffected panes, weights, active subsection, and v1 cleanup', async () => {
    const customV1 = createDockSplit('root', 'row', [
      createDockSplit('left-custom', 'col', [
        createDockPane('pane-script', ['script', 'guide'], 'script'),
        createDockPane('pane-shots', ['shots', 'soundtrack'], 'soundtrack', { folded: true }),
      ], [0.72, 0.28]),
      createDockSplit('center-custom', 'col', [
        createDockPane('pane-stage', ['stage', 'cast'], 'stage'),
        createDockPane('pane-timeline', ['timeline'], 'timeline'),
      ], [0.68, 0.32]),
      createDockSplit('right-custom', 'col', [
        createDockPane('pane-dir', ['camera', 'effects', 'look'], 'look'),
        createDockPane('pane-extra', ['takes', 'blocking', 'development'], 'development'),
      ], [0.55, 0.45]),
    ], [0.28, 0.44, 0.28]);
    localStorage.setItem('portos.dock.film-studio.v1', JSON.stringify({ tree: customV1, presetId: null }));
    try {
      await openFilm(draft, '/film/example/shot/pier');
      // Shot Inspector replaces the most relevant prior shot-direction pane and opens on the former active subsection ('look').
      expect(screen.getByRole('tab', { name: /Shot Inspector/ })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('tab', { name: /Film Look/ })).toHaveAttribute('aria-selected', 'true');

      // Persisted v2 layout retains unaffected pane arrangements, custom weights, folded state, and null presetId; v1 is removed once v2 is saved.
      await waitFor(() => {
        expect(localStorage.getItem('portos.dock.film-studio.v2')).not.toBeNull();
        expect(localStorage.getItem('portos.dock.film-studio.v1')).toBeNull();
      });
      const migratedV2 = JSON.parse(localStorage.getItem('portos.dock.film-studio.v2'));
      expect(migratedV2.presetId).toBeNull();
      expect(migratedV2.tree.sizes).toEqual([0.28, 0.44, 0.28]);
      expect(migratedV2.tree.children[0].sizes).toEqual([0.72, 0.28]);
      expect(migratedV2.tree.children[0].children[0].tabs).toEqual(['script', 'guide', 'ingredients']);
      expect(migratedV2.tree.children[0].children[1].tabs).toEqual(['shots', 'soundtrack']);
      expect(migratedV2.tree.children[0].children[1].folded).toBe(true);
      expect(migratedV2.tree.children[1].children[0].tabs).toEqual(['stage', 'cast']);
      expect(migratedV2.tree.children[1].sizes).toEqual([0.68, 0.32]);
      expect(migratedV2.tree.children[2].children[0].tabs).toEqual(['inspector']);
      expect(migratedV2.tree.children[2].children[1].tabs).toEqual(['development']);
    } finally {
      localStorage.removeItem('portos.dock.film-studio.v1');
      localStorage.removeItem('portos.dock.film-studio.v2');
    }
  });

  it('uses the new default v2 studio layout on fresh installs with no saved v1 or v2 state', async () => {
    localStorage.removeItem('portos.dock.film-studio.v1');
    localStorage.removeItem('portos.dock.film-studio.v2');
    await openFilm(draft, '/film/example/shot/pier');
    expect(screen.getByRole('tab', { name: /Shot Inspector/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Takes & Prompt/ })).toHaveAttribute('aria-selected', 'true');
    expect(localStorage.getItem('portos.dock.film-studio.v2')).toBeNull();
  });

  it('opens the library by URL, loads later pages and searches beyond 100 files, including removed files', async () => {
    devLibrary.current = { devArtifacts: [
      ...Array.from({ length: 101 }, (_, i) => file('Version-' + (i + 1))),
      file('Earlier plan', { deleted: true }),
    ] };
    try {
      open('/film/example/shot/pier?panel=development', draft);
      await screen.findByRole('tab', { name: /Development/ });
      fireEvent.click(workspaceLayoutButton());
      expect(await screen.findByRole('menuitem', { name: 'Development · 101' })).toBeInTheDocument();
      fireEvent.click(workspaceLayoutButton());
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
      const saves = saveWritersRoomDraft.mock.calls.length;
      await openFilm(draft, '/film/example/shot/pier');
      openPanel('development');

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
      expect(boatLine()).toBeInTheDocument();

      fireEvent.click(exportBundleSummary());
      expect(screen.getByText(/3 Development files stay on this machine and are not included/)).toBeInTheDocument();
    } finally {
      devLibrary.current = null;
    }
  });

  it('preserves filmLibrary router state when opening and closing a development artifact', async () => {
    devLibrary.current = { devArtifacts: [file('Floorplan')] };
    const preview = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    try {
      await openFilm(draft, {
        pathname: '/film/example/shot/pier',
        search: '?panel=ingredients&kind=clips&q=tide',
        state: { filmLibrary: '?status=draft' },
      });
      expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
      openPanel('development');
      fireEvent.click(await screen.findByRole('button', { name: /Open Floorplan/ }));
      await screen.findByRole('img', { name: 'Floorplan v1' });
      fireEvent.click(screen.getByRole('button', { name: /Close development file/ }));
      expect(allDraftsLink()).toHaveAttribute('href', '/film?status=draft');
    } finally {
      preview.mockRestore();
      devLibrary.current = null;
    }
  });
});

