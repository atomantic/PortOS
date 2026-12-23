import { cleanup, render, screen, act } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../services/socket', () => ({ default: { on: () => {}, off: () => {}, emit: () => {}, connected: false } }));

const WORK = {
  id: 'example', title: 'Example film', activeDraftVersionId: 'draft', updatedAt: '2026-01-01T00:00:00.000Z',
  drafts: [{ id: 'draft', label: 'Draft 1' }], activeDraftBody: 'INT. ROOM\n\n[[SHOT A1 4s | Door]]\nA door.\n',
};
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

let loaded;
let hold;
let Film;
let router;
beforeEach(async () => {
  vi.resetModules();
  loaded = false;
  hold = Promise.withResolvers();
  vi.doMock('../components/film/FilmWorkspace', async () => {
    loaded = true;
    await hold.promise;
    return { default: ({ shotId }) => <p data-testid="workspace">{shotId}</p> };
  });
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = new URL(String(typeof input === 'string' ? input : input.url), 'http://localhost');
    return json(url.pathname === '/api/writers-room/works/example' ? WORK : []);
  }));
  router = await import('../lib/router/index.js');
  ({ default: Film } = await import('./Film.jsx'));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const renderAt = (path) => {
  const { MemoryRouter, Route, Routes } = router;
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/film" element={<Film />} />
        <Route path="/film/:workId/shot/:shotId" element={<Film />} />
      </Routes>
    </MemoryRouter>,
  );
};

it('shows the library without fetching the editor', async () => {
  renderAt('/film');
  await act(() => vi.dynamicImportSettled());
  expect(loaded).toBe(false);
});

it('a deep link to a shot holds a skeleton, then opens that shot', async () => {
  renderAt('/film/example/shot/A1');
  await screen.findByRole('status', { name: 'Loading editor' });
  await act(async () => {
    hold.resolve();
    await vi.dynamicImportSettled();
  });
  expect((await screen.findByTestId('workspace')).textContent).toBe('A1');
});
