import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useSearchParams } from '../../lib/router/index.js';
import DevArtifactDrawer from '../musicVideo/DevArtifactDrawer';

const makeArtifact = (mimeType, extra = {}) => ({
  id: 'artifact', title: 'Plan', kind: 'treatment', version: 3, mimeType,
  versions: [1, 2, 3].map((n) => ({ version: n, source: 'upload', createdAt: '2026-01-01', mimeType })),
  ...extra,
});

function Harness({ artifact }) {
  const [params, setParams] = useSearchParams();
  const edit = (fn) => setParams((prev) => { const next = new URLSearchParams(prev); fn(next); return next; });
  return (
    <>
      <output data-testid="search">{params.toString()}</output>
      <DevArtifactDrawer open project={{ id: 'project' }} artifact={artifact}
        version={Number(params.get('v')) || null}
        onVersionChange={(v) => edit((n) => n.set('v', String(v)))}
        compareVersion={Number(params.get('vs')) || null}
        onCompareChange={(vs, v) => edit((n) => { if (vs) n.set('vs', String(vs)); else n.delete('vs'); if (v) n.set('v', String(v)); })} />
    </>
  );
}
const mount = (artifact, url = '/') => render(<MemoryRouter initialEntries={[url]}><Harness artifact={artifact} /></MemoryRouter>);

afterEach(() => vi.unstubAllGlobals());

it('diffs two Markdown versions, keeps both params in the URL and restores them on reload', async () => {
  const texts = { 2: 'alpha beta', 3: 'alpha gamma' };
  vi.stubGlobal('fetch', vi.fn((url) => Promise.resolve({ ok: true, text: () => Promise.resolve(texts[/version=(\d)/.exec(url)?.[1] ?? 3]) })));
  const artifact = makeArtifact('text/markdown');
  const { unmount } = mount(artifact);
  fireEvent.change(screen.getByRole('combobox', { name: 'Compare with' }), { target: { value: '2' } });
  expect(screen.getByTestId('search')).toHaveTextContent('vs=2');
  expect(await screen.findByText('beta')).toBeInTheDocument();
  expect(screen.getByText('gamma')).toBeInTheDocument();
  unmount();
  mount(artifact, '/?v=3&vs=2');
  expect(await screen.findByText('beta')).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Compare with' })).toHaveValue('2');
});

it('sets both params from "Compare with previous"', () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  mount(makeArtifact('text/markdown'));
  fireEvent.click(screen.getByText('Version history · 3'));
  fireEvent.click(screen.getByRole('button', { name: 'Compare v2 with previous' }));
  expect(screen.getByTestId('search')).toHaveTextContent('v=2');
  expect(screen.getByTestId('search')).toHaveTextContent('vs=1');
});

it('shows two image versions side by side and swaps the overlay on click', () => {
  mount(makeArtifact('image/png'), '/?vs=2');
  expect(screen.getByAltText('Plan v2')).toBeInTheDocument();
  expect(screen.getByAltText('Plan v3')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Swap view' }));
  expect(screen.getAllByRole('img')).toHaveLength(1);
  expect(screen.getByAltText('Plan v3')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Click to switch/ }));
  expect(screen.getByAltText('Plan v2')).toBeInTheDocument();
});

it('shows the file-missing state in the pane of a missing version', () => {
  const artifact = makeArtifact('image/png');
  artifact.versions[1].missing = true;
  mount(artifact, '/?vs=2');
  expect(screen.getByRole('alert')).toHaveTextContent('File missing');
});

it('offers no Compare control for a single-version file', () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  const artifact = makeArtifact('text/markdown', { version: 1, versions: [{ version: 1, source: 'upload', createdAt: '2026-01-01' }] });
  mount(artifact);
  expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull();
});
