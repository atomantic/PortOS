import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

vi.mock('../services/apiExplorer', () => ({
  listExploreBoard: vi.fn(), getExploreTree: vi.fn(), writeExploreVariations: vi.fn(), previewExploreRound: vi.fn(), startExploreRound: vi.fn(),
}));
vi.mock('../services/apiCatalog', () => ({ createCatalogIngredient: vi.fn(), setCatalogIngredientPortrait: vi.fn() }));
vi.mock('../services/apiUniverseBuilder', () => ({ listUniverseNames: vi.fn(async () => [{ id: 'uni-1', name: 'Example universe' }]) }));
vi.mock('../hooks/useCatalogTypes.jsx', () => ({ useCatalogTypes: () => ({
  getType: (type) => ({ primaryContentKey: type === 'character' ? 'physicalDescription' : 'description' }),
}) }));
vi.mock('../hooks/useModelInputPreview', () => ({ useModelInputPreview: () => ({ preview: { sentPrompt: 'example' }, error: null }) }));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'example-api', name: 'Example API' }),
}));
// Each rendering option's progress is driven from the test through `jobs.set(jobId, state)`.
const jobs = vi.hoisted(() => ({ setters: new Map(), set(jobId, state) { this.setters.get(jobId)(state); } }));
vi.mock('../hooks/useMediaJobProgress', async () => {
  const { useState } = await import('react');
  return { default: (jobId) => {
    const [state, setState] = useState({ status: 'running', progress: 0.5 });
    jobs.setters.set(jobId, setState);
    return state;
  } };
});
vi.mock('../components/imageGen/GalleryImagePicker', () => ({ default: ({ open, onSelect }) => (open
  ? <button type="button" onClick={() => onSelect({ filename: 'mood.png' })}>gallery pick</button> : null) }));
vi.mock('../components/imageGen/RecordRenderPinRow', () => ({ default: ({ label, imageMode, onChange }) => (
  <button type="button" onClick={() => onChange({ imageMode: 'codex', imageModelId: null })}>{label}: {imageMode || 'default'}</button>) }));
vi.mock('../components/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>Runs on Example API</span> }));
vi.mock('../components/ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import Explorer from './Explorer';
import { getExploreTree, listExploreBoard, startExploreRound, writeExploreVariations } from '../services/apiExplorer';
import { createCatalogIngredient, setCatalogIngredientPortrait } from '../services/apiCatalog';

let location;
function Where() { location = useLocation(); return null; }
const mount = (path = '/explorer') => render(<MemoryRouter initialEntries={[path]}>
  <Routes>
    <Route path="/explorer" element={<Explorer />} />
    <Route path="/explorer/:filename" element={<Explorer />} />
    <Route path="*" element={null} />
  </Routes>
  <Where />
</MemoryRouter>);

const tree = { root: 'root.png', focus: 'a.png', truncated: false, nodes: [
  { filename: 'root.png', parent: null, kind: 'place', idea: 'A flooded arcade.' },
  { filename: 'a.png', parent: 'root.png', kind: 'place', idea: 'A flooded arcade.', variation: 'Neon still lit.' },
  { filename: 'b.png', parent: 'root.png', kind: 'place', variation: 'Overgrown.' },
  { filename: 'a1.png', parent: 'a.png', kind: 'place', variation: 'Seen from above.' },
] };

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks();
  listExploreBoard.mockResolvedValue({ items: [{ filename: 'root.png', parent: null, kind: 'place', idea: 'A flooded arcade.', children: 2 }], total: 1 });
  getExploreTree.mockResolvedValue(tree);
  writeExploreVariations.mockResolvedValue({ lines: ['One.', 'Two.', 'Three.'], sentPrompt: 'sent', promptAdditions: [] });
  startExploreRound.mockResolvedValue({ round: 'r1', jobs: [{ jobId: 'job-1', variation: 'One.' }, { jobId: 'job-2', variation: 'Two.' }] });
});

describe('Explorer board', () => {
  it('starts a round of the picked kind with model-written variations, and a landed option joins the board', async () => {
    mount();
    expect(await screen.findByRole('link', { name: 'Explore: A flooded arcade.' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Object' }));
    expect(new URLSearchParams(location.search).get('kind')).toBe('object');
    fireEvent.change(screen.getByLabelText('Idea'), { target: { value: 'A brass key.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reference image' }));
    fireEvent.click(screen.getByRole('button', { name: 'gallery pick' }));
    fireEvent.click(screen.getByRole('button', { name: 'Image service and prompt writer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Images: default' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Explore 3 object options' })); });
    expect(writeExploreVariations).toHaveBeenCalledWith(expect.objectContaining({ kind: 'object', prompt: 'A brass key.', count: 3 }), { silent: true });
    expect(startExploreRound).toHaveBeenCalledWith({ kind: 'object', prompt: 'A brass key.', referenceImageFiles: ['mood.png'],
      imageMode: 'codex', imageModelId: null, lines: ['One.', 'Two.', 'Three.'] }, { silent: true });
    expect(screen.getByRole('progressbar', { name: 'Rendering: One.' }).getAttribute('aria-valuenow')).toBe('50');
    act(() => jobs.set('job-1', { status: 'completed', filename: 'job-1.png' }));
    expect(await screen.findByRole('link', { name: 'Explore: One.' })).toBeTruthy();
    expect(screen.queryByRole('progressbar', { name: 'Rendering: One.' })).toBeNull();
    expect(JSON.parse(sessionStorage.getItem('explorer_pending_board'))).toEqual([{ jobId: 'job-2', variation: 'Two.', aspect: '1024 / 1024' }]);
  });

  it('opens an existing history image as the exploration target, as the picked kind', async () => {
    mount('/explorer?kind=place');
    fireEvent.click(await screen.findByRole('button', { name: 'From history' }));
    fireEvent.click(screen.getByRole('button', { name: 'gallery pick' }));
    await waitFor(() => expect(location.pathname).toBe('/explorer/mood.png'));
    expect(location.search).toBe('?kind=place');
    expect(startExploreRound).not.toHaveBeenCalled();
  });

  it('renders the idea as written when variations fail, and says so', async () => {
    writeExploreVariations.mockRejectedValue(new Error('No provider'));
    mount();
    fireEvent.change(await screen.findByLabelText('Idea'), { target: { value: 'A lighthouse keeper.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Explore 3 cast options' })); });
    expect(startExploreRound.mock.calls[0][0].lines).toEqual(['', '', '']);
    expect(screen.getByRole('status').textContent).toContain('No provider');
  });

  it('skips the model when variations are turned off, and remembers that choice', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Image service and prompt writer' }));
    fireEvent.click(screen.getByLabelText('Model writes prompts'));
    fireEvent.change(screen.getByLabelText('Idea'), { target: { value: 'A lighthouse keeper.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Explore 3 cast options' })); });
    expect(writeExploreVariations).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('portos.explorer.options')).vary).toBe(false);
  });
});

describe('Explorer picked image', () => {
  it('shows the path, the other options and the deeper options, and branches with a steer', async () => {
    mount('/explorer/a.png');
    const path = within(await screen.findByRole('navigation', { name: 'Path to this option' }));
    expect(path.getByRole('link', { name: 'Starting point' }).getAttribute('href')).toBe('/explorer/root.png');
    expect(path.getByRole('link', { name: 'Step 1' }).getAttribute('aria-current')).toBe('true');
    const map = within(screen.getByRole('region', { name: 'Exploration tree' }));
    expect(map.getByRole('link', { name: 'Overgrown.' }).getAttribute('href')).toBe('/explorer/b.png');
    expect(map.getByRole('link', { name: 'Neon still lit.' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('link', { name: 'Explore: Seen from above.' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Steer the next options (optional)'), { target: { value: 'At night.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '3 more, steered' })); });
    expect(startExploreRound).toHaveBeenCalledWith(expect.objectContaining({ kind: 'place', parent: 'a.png', note: 'At night.', referenceImageFiles: [] }), { silent: true });
    act(() => jobs.set('job-1', { status: 'failed', error: 'Runtime is down' }));
    expect(screen.getByRole('alert').textContent).toContain('Runtime is down');
    act(() => jobs.set('job-2', { status: 'completed', filename: 'job-2.png' }));
    expect(await screen.findByRole('link', { name: 'Explore: Two.' })).toBeTruthy();
  });

  it('walks the tree with the arrow keys, but not while typing, and remembers the enlarged map', async () => {
    mount('/explorer/a.png');
    const steer = await screen.findByLabelText('Steer the next options (optional)');
    fireEvent.keyDown(steer, { key: 'ArrowRight' });
    expect(location.pathname).toBe('/explorer/a.png');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => expect(location.pathname).toBe('/explorer/b.png'));
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    await waitFor(() => expect(location.pathname).toBe('/explorer/root.png'));
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    await waitFor(() => expect(location.pathname).toBe('/explorer/a.png'));
    fireEvent.click(await screen.findByRole('button', { name: 'Enlarge the tree' }));
    expect(screen.getByRole('button', { name: 'Shrink the tree' }).getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('portos.explorer.treeLarge')).toBe('true');
  });

  it('saves the picked option as a catalog record with the image as its portrait', async () => {
    createCatalogIngredient.mockResolvedValue({ id: 'cat-plc-1', name: 'Example arcade', type: 'place' });
    setCatalogIngredientPortrait.mockResolvedValue({});
    mount('/explorer/a.png');
    fireEvent.click(await screen.findByRole('button', { name: 'Save to catalog' }));
    expect(screen.getByLabelText('Description').value).toBe('A flooded arcade.\n\nNeon still lit.');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example arcade' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(createCatalogIngredient).toHaveBeenCalledWith({ type: 'place', name: 'Example arcade', tags: [],
      payload: { description: 'A flooded arcade.\n\nNeon still lit.' } }, { silent: true });
    expect(setCatalogIngredientPortrait).toHaveBeenCalledWith('cat-plc-1', { mediaKey: 'a.png' }, { silent: true });
    await waitFor(() => expect(location.pathname).toBe('/environments/cat-plc-1'));
  });

  it('offers a retry and a way back when the tree cannot be read', async () => {
    getExploreTree.mockRejectedValue(new Error('Image not found in media history'));
    mount('/explorer/missing.png');
    expect((await screen.findByRole('alert')).textContent).toContain('Image not found in media history');
    expect(screen.getByRole('link', { name: 'Back to the board' }).getAttribute('href')).toBe('/explorer');
  });
});
