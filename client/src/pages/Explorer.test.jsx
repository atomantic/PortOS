import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('../hooks/useMediaCompletionRefresh', () => ({ useMediaCompletionRefresh: refresh }));
vi.mock('../services/apiExplorer', () => ({
  listExploreBoard: vi.fn(), getExploreTree: vi.fn(), writeExploreVariations: vi.fn(), previewExploreRound: vi.fn(), startExploreRound: vi.fn(),
}));
vi.mock('../services/apiCatalog', () => ({ createCatalogIngredient: vi.fn(), setCatalogIngredientPortrait: vi.fn() }));
vi.mock('../services/apiUniverseBuilder', () => ({ listUniverseNames: vi.fn(async () => [{ id: 'uni-1', name: 'Example universe' }]) }));
vi.mock('../hooks/useCatalogTypes.jsx', () => ({ useCatalogTypes: () => ({
  getType: (type) => ({ primaryContentKey: type === 'character' ? 'physicalDescription' : 'description' }),
}) }));
const previewInput = vi.hoisted(() => vi.fn(() => ({ preview: { sentPrompt: 'example' }, error: null })));
vi.mock('../hooks/useModelInputPreview', () => ({ useModelInputPreview: previewInput }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({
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
vi.mock('../components/models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>Runs on Example API</span> }));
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
  it('retains an over-limit idea without starting a preview or round', async () => {
    mount();
    const idea = await screen.findByLabelText('Idea');
    const text = 'x'.repeat(2001);
    fireEvent.change(idea, { target: { value: text } });
    expect(idea).toHaveValue(text);
    expect(idea).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: /Explore 3 cast options/ })).toBeDisabled();
    expect(previewInput.mock.lastCall[2]).toMatchObject({ enabled: false });
    expect(startExploreRound).not.toHaveBeenCalled();
  });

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
      imageMode: 'codex', imageModelId: null, variationLevel: 4, lines: ['One.', 'Two.', 'Three.'] }, { silent: true });
    expect(screen.getByRole('progressbar', { name: 'Rendering: One.' }).getAttribute('aria-valuenow')).toBe('50');
    act(() => jobs.set('job-1', { status: 'completed', filename: 'job-1.png' }));
    expect(await screen.findByRole('link', { name: 'Explore: One.' })).toBeTruthy();
    expect(screen.queryByRole('progressbar', { name: 'Rendering: One.' })).toBeNull();
    expect(JSON.parse(sessionStorage.getItem('explorer_pending_board'))).toEqual([{ jobId: 'job-2', variation: 'Two.', aspect: '1024 / 1024', variationLevel: 4, kind: 'object', idea: 'A brass key.' }]);
  });

  it('opts into standard sheets for all cast rounds without applying them to objects or places', async () => {
    mount();
    const toggle = 'Standard cast reference sheet';
    expect((await screen.findByLabelText(toggle)).checked).toBe(false);
    fireEvent.click(screen.getByLabelText(toggle));
    fireEvent.change(screen.getByLabelText('Sheet name'), { target: { value: 'Robin' } });
    fireEvent.change(screen.getByLabelText('Idea'), { target: { value: 'A lighthouse keeper.' } });
    const subject = { kind: 'character', castSheet: { name: 'Robin' }, prompt: 'A lighthouse keeper.' };
    expect(previewInput.mock.lastCall[1]).toMatchObject(subject);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Explore 3 cast options' })); });
    expect(writeExploreVariations.mock.calls[0][0]).toMatchObject(subject);
    expect(startExploreRound.mock.calls[0][0]).toMatchObject({ ...subject, lines: ['One.', 'Two.', 'Three.'] });
    expect(screen.getByRole('progressbar', { name: 'Rendering: One.' }).style.aspectRatio).toBe('3 / 2');
    expect(JSON.parse(localStorage.getItem('portos.explorer.options')).castSheet).toBe(true);
    expect(localStorage.getItem('portos.explorer.options')).not.toContain('Robin');
    for (const name of ['Object', 'Environment']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.queryByLabelText(toggle)).toBeNull();
      expect(previewInput.mock.lastCall[1]).not.toHaveProperty('castSheet');
    }
  });

  it('locks and explores separate features, with optional directions and no spillover into other kinds', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Idea'), { target: { value: 'A station attendant.' } });
    fireEvent.click(screen.getByText('Cast features'));
    const button = name => screen.getByRole('button', { name });
    fireEvent.click(button('Lock Face'));
    fireEvent.click(button('Explore Clothing style'));
    fireEvent.change(screen.getByLabelText('Clothing style direction'), { target: { value: 'Wool coats' } });
    const castFeatures = { face: { mode: 'lock' }, clothing: { mode: 'explore', hint: 'Wool coats' } };
    expect(previewInput.mock.lastCall[1].castFeatures).toEqual(castFeatures);
    await act(async () => { fireEvent.click(button('Explore 3 cast options')); });
    expect(writeExploreVariations.mock.calls[0][0].castFeatures).toEqual(castFeatures);
    expect(startExploreRound.mock.calls[0][0].castFeatures).toEqual(castFeatures);
    fireEvent.click(button('Lock Clothing style'));
    expect(previewInput.mock.lastCall[1].castFeatures.clothing).toEqual({ mode: 'lock', hint: 'Wool coats' });
    fireEvent.click(button('Explore Face'));
    expect(button('Lock Face').getAttribute('aria-pressed')).toBe('false');
    expect(button('Explore Face').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button('Explore Face'));
    expect(previewInput.mock.lastCall[1].castFeatures).not.toHaveProperty('face');
    fireEvent.click(screen.getByRole('tab', { name: 'Object' }));
    expect(screen.queryByText('Cast features')).toBeNull();
    expect(previewInput.mock.lastCall[1]).not.toHaveProperty('castFeatures');
    expect(JSON.parse(sessionStorage.getItem('explorer_pending_board'))[0].castFeatures).toEqual(castFeatures);
  });

  it('shows progress while writing, queueing and waiting for images', async () => {
    const writing = Promise.withResolvers();
    const queueing = Promise.withResolvers();
    writeExploreVariations.mockReturnValueOnce(writing.promise);
    startExploreRound.mockReturnValueOnce(queueing.promise);
    mount();
    fireEvent.change(await screen.findByLabelText('Idea'), { target: { value: 'A lighthouse keeper.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Explore 3 cast options' }));
    expect(screen.getByRole('status').textContent).toContain('Writing variations');
    await act(async () => writing.resolve({ lines: ['One.', 'Two.', 'Three.'] }));
    expect(screen.getByRole('status').textContent).toContain('Queueing options');
    await act(async () => queueing.resolve({ jobs: [{ jobId: 'last' }] }));
    expect(screen.getByRole('status').textContent).toContain('1 option pending');
    act(() => jobs.set('last', { status: 'completed', filename: 'last.png' }));
    expect(screen.queryByRole('status')).toBeNull();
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
  it('starts three options from a leaf once, carrying the slider and sheet into the picked branch', async () => {
    const castFeatures = { face: { mode: 'lock' }, clothing: { mode: 'explore' } };
    const castSheet = { name: 'Robin' };
    const nodes = [
      { filename: 'sheet.png', kind: 'character', castSheet },
      { filename: 'crop.png', parent: 'sheet.png', kind: 'character', variation: 'Short crop.', castSheet, castFeatures },
    ];
    getExploreTree.mockResolvedValue({ nodes });
    startExploreRound.mockResolvedValueOnce({ jobs: ['first', 'second', 'third'].map(jobId => ({ jobId })) });
    mount('/explorer/sheet.png');
    const pick = await screen.findByRole('button', { name: /Generate from Short crop/ });
    expect(screen.getByLabelText('Standard cast reference sheet').checked).toBe(true);
    const slider = screen.getByRole('slider', { name: 'Variation strength' });
    expect(slider.getAttribute('aria-valuetext')).toBe('Bold');
    fireEvent.change(slider, { target: { value: '5' } });
    expect(previewInput.mock.lastCall[1].variationLevel).toBe(5);
    expect(startExploreRound).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(pick); fireEvent.click(pick); });
    expect(location.pathname).toBe('/explorer/crop.png');
    expect(await screen.findByRole('status')).toHaveTextContent('3 options pending');
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('Radical');
    expect(JSON.parse(localStorage.getItem('portos.explorer.options')).variationLevel).toBe(5);
    const selected = { parent: 'crop.png', kind: 'character', castSheet, castFeatures, variationLevel: 5 };
    expect(writeExploreVariations.mock.calls[0][0]).toMatchObject({ ...selected, count: 3 });
    expect(startExploreRound.mock.calls[0][0]).toMatchObject({ ...selected, lines: ['One.', 'Two.', 'Three.'] });
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Path to this option' })).getByRole('link', { name: 'Starting point' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Explore: Short crop.' }));
    await screen.findByRole('status');
    expect(startExploreRound).toHaveBeenCalledTimes(1);
    expect(writeExploreVariations).toHaveBeenCalledTimes(1);
  });

  it('opens existing branches without generating and allows picking with the writer off', async () => {
    localStorage.setItem('portos.explorer.options', JSON.stringify({ vary: false, variationLevel: 40 }));
    mount();
    fireEvent.click(await screen.findByRole('link', { name: 'View 2 options' }));
    await screen.findByRole('link', { name: 'Explore: Overgrown.' });
    expect(startExploreRound).not.toHaveBeenCalled();
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('Bold');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate from Overgrown/ })); });
    expect(startExploreRound.mock.calls[0][0]).toMatchObject({ parent: 'b.png', variationLevel: 4, lines: ['', '', ''] });
    expect(writeExploreVariations).not.toHaveBeenCalled();
  });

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
    expect(screen.getByRole('status').textContent).toContain('2 options pending');
    expect(JSON.parse(sessionStorage.getItem('explorer_pending_a.png'))[0].note).toBe('At night.');
    act(() => jobs.set('job-1', { status: 'failed', error: 'Runtime is down' }));
    expect(screen.getByRole('alert').textContent).toContain('Runtime is down');
    act(() => jobs.set('job-2', { status: 'completed', filename: 'job-2.png' }));
    expect(await screen.findByRole('link', { name: 'Explore: Two.' })).toBeTruthy();
  });

  it('restores sheet mode on a branch, keeps the caption with its subject and lets the user turn it off', async () => {
    localStorage.setItem('portos.explorer.options', JSON.stringify({ castSheet: true, vary: false }));
    getExploreTree.mockResolvedValue({ nodes: [
      { filename: 'portrait.png', kind: 'character', width: 512, height: 768 },
      { filename: 'sheet.png', kind: 'character', parent: 'portrait.png', castSheet: { name: 'Robin' } },
    ] });
    mount('/explorer/sheet.png');
    expect((await screen.findByLabelText('Sheet name')).value).toBe('Robin');
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Path to this option' })).getByRole('link', { name: 'Starting point' }));
    await waitFor(() => expect(screen.getByLabelText('Sheet name').value).toBe(''));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '3 more like this' })); });
    expect(startExploreRound.mock.calls[0][0]).toMatchObject({ castSheet: {}, parent: 'portrait.png', lines: ['', '', ''] });
    expect(writeExploreVariations).not.toHaveBeenCalled();
    expect(screen.getByRole('progressbar', { name: 'Rendering: One.' }).style.aspectRatio).toBe('3 / 2');
    fireEvent.click(screen.getByLabelText('Standard cast reference sheet'));
    expect(previewInput.mock.lastCall[1]).not.toHaveProperty('castSheet');
    expect(screen.queryByLabelText('Sheet name')).toBeNull();
  });

  it('carries feature choices down the picked branch, including without a writer, and clears them explicitly', async () => {
    localStorage.setItem('portos.explorer.options', JSON.stringify({ castSheet: true, vary: false }));
    const features = { face: { mode: 'lock' }, age: { mode: 'explore', hint: '40 to 60' } };
    getExploreTree.mockResolvedValue({ nodes: [
      { filename: 'original.png', kind: 'character' },
      { filename: 'look.png', kind: 'character', parent: 'original.png', castFeatures: features },
    ] });
    mount('/explorer/look.png');
    fireEvent.click(await screen.findByText('Cast features'));
    expect(screen.getByLabelText('Age direction').value).toBe('40 to 60');
    expect(screen.getByRole('button', { name: 'Lock Face' }).getAttribute('aria-pressed')).toBe('true');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '3 more, steered' })); });
    expect(startExploreRound.mock.calls[0][0]).toMatchObject({ castSheet: {}, castFeatures: features, lines: ['', '', ''] });
    expect(writeExploreVariations).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all features' }));
    expect(previewInput.mock.lastCall[1]).not.toHaveProperty('castFeatures');
    expect(screen.queryByLabelText('Age direction')).toBeNull();
    startExploreRound.mockResolvedValueOnce({ jobs: [{ jobId: 'next-option' }] });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '3 more like this' })); });
    expect(startExploreRound.mock.calls[1][0]).not.toHaveProperty('castFeatures');
  });

  it('shows options completed from another tab without losing the current steer', async () => {
    mount('/explorer/a.png');
    const steer = await screen.findByLabelText('Steer the next options (optional)');
    fireEvent.change(steer, { target: { value: 'Late at night.' } });
    getExploreTree.mockResolvedValueOnce({ ...tree, nodes: [...tree.nodes,
      { filename: 'arrived.png', parent: 'a.png', kind: 'place', note: 'Still water.' },
    ] });
    act(() => refresh.mock.lastCall[0].onImageCompleted());
    expect(await screen.findByRole('link', { name: 'Explore: Still water.' })).toBeTruthy();
    expect(screen.getByLabelText('Steer the next options (optional)').value).toBe('Late at night.');
  });

  it('keeps the step, direction and variation available when revisiting a branch', async () => {
    getExploreTree.mockResolvedValue({ ...tree, nodes: [...tree.nodes, {
      filename: 'leaf.png', parent: 'a1.png', kind: 'place', note: 'At night.', variation: 'Warm lights.',
    }] });
    mount('/explorer/leaf.png');
    const path = within(await screen.findByRole('navigation', { name: 'Path to this option' }));
    expect(path.getByText('Step 3')).toBeTruthy();
    expect(path.getByRole('link', { name: 'Step 3' }).getAttribute('aria-current')).toBe('true');
    const summary = screen.getByText('How this option was made');
    fireEvent.click(summary);
    expect(summary.parentElement.textContent).toContain('At night.');
    expect(summary.parentElement.textContent).toContain('Warm lights.');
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
