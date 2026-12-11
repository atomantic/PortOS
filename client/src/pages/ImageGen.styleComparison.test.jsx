import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { imageGenModel, loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';
import { MockEventSource } from '../test/mockEventSource';

await loadImageGenPage();

const presets = [
  { id: 'ink', label: 'Ink', prompt: 'Crosshatched ink', negativePrompt: 'soft edges' },
  { id: 'gouache', label: 'Gouache', prompt: 'Opaque gouache', negativePrompt: 'gloss' },
  { id: 'photo', label: 'Photo', prompt: 'Film photograph', negativePrompt: 'line art' },
];

const chooseStyles = async (...ids) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Compare styles' })); });
  const picker = screen.getByRole('combobox', { name: 'Add comparison preset' });
  await within(picker).findByRole('option', { name: 'Ink' });
  for (const id of ids) fireEvent.change(picker, { target: { value: id } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Review ${ids.length} image jobs` })); });
};

const queueButton = async (count) => {
  const button = screen.getByRole('button', { name: `Queue ${count} image jobs` });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

const styleTile = (name) => within(screen.getByRole('article', { name }));

describe('Image Gen style comparison', () => {
  beforeEach(() => {
    resetImageGenMockState();
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    state.stylePresets = presets;
    state.previewImagePrompt.mockImplementation(async (body) => ({
      sentPrompt: `Model input: ${body.prompt}`,
      sentNegativePrompt: body.negativePrompt,
      promptAdditions: body.promptAdditions,
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it('reviews exact per-style prompts before submitting a shared render snapshot', async () => {
    state.generateImage.mockResolvedValueOnce({ jobId: 'job-ink' })
      .mockResolvedValueOnce({ jobId: 'job-gouache' })
      .mockRejectedValueOnce(new Error('Queue is full'));
    await renderImageGenPage('/media/image', { strict: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Negative Prompt' }), { target: { value: 'letters' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Seed' }), { target: { value: '0' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Style preset', exact: true }), { target: { value: 'photo' } });
    expect(state.generateImage).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Compare styles' })); });
    const comparisonPicker = screen.getByRole('combobox', { name: 'Add comparison preset' });
    await within(comparisonPicker).findByRole('option', { name: 'Ink' });
    for (const { id } of presets) fireEvent.change(comparisonPicker, { target: { value: id } });
    expect(comparisonPicker).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review 3 image jobs' })); });
    const confirm = await queueButton(3);
    expect(state.generateImage).not.toHaveBeenCalled();
    expect(styleTile('Ink').getByText(/Model input: Crosshatched ink\. A lighthouse/)).toBeInTheDocument();
    expect(styleTile('Gouache').getByText(/Negative prompt: letters, gloss/)).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A changed prompt' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Seed' }), { target: { value: '99' } });
    await act(async () => { fireEvent.click(confirm); });
    const bodies = state.generateImage.mock.calls.map(([body]) => body);
    expect(bodies).toHaveLength(3);
    for (const [index, body] of bodies.entries()) {
      expect(body).toMatchObject({
        modelId: 'dev', width: 1024, height: 1024, seed: 0, steps: 20, guidance: 3.5, quantize: '8', mode: 'local',
        prompt: `${presets[index].prompt}. A lighthouse`,
        negativePrompt: `letters, ${presets[index].negativePrompt}`,
      });
      expect(state.previewImagePrompt).toHaveBeenCalledWith(body, { silent: true });
    }
    const [shared, ...otherControls] = bodies.map(({ prompt, negativePrompt, promptAdditions, ...controls }) => controls);
    expect(otherControls).toEqual([shared, shared]);
    const [ink, gouache] = MockEventSource.instances;
    await act(async () => {
      ink.emit({ type: 'complete', result: { path: '/data/images/ink.png' } });
      gouache.emit({ type: 'error', error: 'Runtime failed' });
    });
    expect(styleTile('Ink').getByRole('img', { name: 'Ink result' })).toHaveAttribute('src', '/data/images/ink.png');
    expect(styleTile('Gouache').getByRole('alert')).toHaveTextContent('Runtime failed');
    expect(styleTile('Photo').getByRole('alert')).toHaveTextContent('Queue is full');
    expect(screen.getByRole('link', { name: 'Open Media History' })).toHaveAttribute('href', '/media/history');
  });

  it('shares a generated seed, detaches closed comparisons, and ignores their late events', async () => {
    state.generateImage.mockResolvedValueOnce({ jobId: 'old-ink' })
      .mockResolvedValueOnce({ jobId: 'old-gouache' })
      .mockResolvedValueOnce({ jobId: 'new-ink' })
      .mockResolvedValueOnce({ jobId: 'new-photo' });
    await renderImageGenPage();

    await chooseStyles('ink', 'gouache');
    const initialConfirm = await queueButton(2);
    await act(async () => { fireEvent.click(initialConfirm); });
    const [oldInk, oldGouache] = MockEventSource.instances;
    const seed = state.generateImage.mock.calls[0][0].seed;
    expect(Number.isSafeInteger(seed)).toBe(true);
    expect(state.generateImage.mock.calls[1][0].seed).toBe(seed);

    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    expect(oldInk.closed && oldGouache.closed).toBe(true);
    await chooseStyles('ink', 'photo');
    const laterConfirm = await queueButton(2);
    await act(async () => { fireEvent.click(laterConfirm); });

    await act(async () => {
      oldInk.emit({ type: 'complete', result: { path: '/data/images/old.png' } });
      oldGouache.emit({ type: 'error', error: 'Old job failed' });
      MockEventSource.instances[2].emit({ type: 'complete', result: { path: '/data/images/new.png' } });
    });
    expect(styleTile('Ink').getByRole('img')).toHaveAttribute('src', '/data/images/new.png');
    expect(styleTile('Photo').getByRole('status')).toHaveTextContent('Queued');
    expect(screen.queryByText('Old job failed')).not.toBeInTheDocument();
  });

  it('leaves normal batch generation on the applied style and settings', async () => {
    await renderImageGenPage();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Style preset', exact: true }), { target: { value: 'ink' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Batch size' }), { target: { value: '2' } });
    fireEvent.blur(screen.getByRole('spinbutton', { name: 'Batch size' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate/ })); });
    expect(state.generateImage).toHaveBeenCalledTimes(2);
    const [first, second] = state.generateImage.mock.calls.map(([body]) => body);
    expect(first).toMatchObject({ prompt: 'Crosshatched ink. A lighthouse', negativePrompt: 'soft edges', seed: undefined });
    expect(second).toEqual(first);
  });

  it('offers comparison only for local text-to-image models with seed support', async () => {
    state.models = [imageGenModel('edit', { editOnly: true }), imageGenModel('no-seed', { supportsSeed: false }), imageGenModel('dev')];
    await renderImageGenPage('/media/image?modelId=edit');
    expect(screen.queryByRole('button', { name: 'Compare styles' })).not.toBeInTheDocument();
    const picker = screen.getByRole('combobox', { name: 'Model' });
    await act(async () => { fireEvent.change(picker, { target: { value: 'no-seed' } }); });
    expect(screen.queryByRole('button', { name: 'Compare styles' })).not.toBeInTheDocument();
    await act(async () => { fireEvent.change(picker, { target: { value: 'dev' } }); });
    expect(screen.getByRole('button', { name: 'Compare styles' })).toBeInTheDocument();
    expect(state.generateImage).not.toHaveBeenCalled();
  });
});
