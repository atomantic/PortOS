import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  imageGenModel,
  imageGenPeer,
  loadImageGenPage,
  renderImageGenPage,
  resetImageGenMockState,
  state,
} from '../test/imageGenPageMocks.jsx';

vi.mock('../hooks/useRunwayCatalog.js', () => ({
  useRunwayCatalog: () => ({ imageModels: [{ id: 'gen4_image', label: 'Runway Gen-4 Image' }] }),
}));

await loadImageGenPage();

const prompt = 'A lighthouse at dusk';
const editModel = imageGenModel('example-edit', { editOnly: true });
const cloud = (mode, config = {}) => ({ imageGen: { mode, [mode]: { enabled: true, ...config } } });
const disconnected = async () => ({ connected: false, reason: 'Backend offline' });
const selectEditModel = () => { state.models = [editModel]; };

const generateButton = () => screen.getByRole('button', { name: /^Generate$/ });

async function mount({ arrange, text = prompt, peer = false, universeStyle = false }) {
  arrange?.();
  if (peer) state.peers = [imageGenPeer()];
  await renderImageGenPage();
  fireEvent.change(await screen.findByLabelText('Prompt'), { target: { value: text } });
  if (universeStyle) fireEvent.click(screen.getByRole('button', { name: 'Use universe style' }));
  if (peer) {
    fireEvent.change(await screen.findByRole('combobox', { name: /generation target/i }), { target: { value: 'peer-example' } });
  }
}

// Submitting the form directly reaches `handleGenerate` even while the button is
// disabled, so each case pins that the handler and the button agree.
const submit = () => act(async () => { fireEvent.submit(generateButton().form); });

describe('ImageGen submit gate', () => {
  beforeEach(() => {
    resetImageGenMockState();
  });

  it('ignores repeated submits during both the initial POST and a follow-up queue POST', async () => {
    let acknowledge;
    let acknowledgeQueued;
    state.generateImage
      .mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { acknowledgeQueued = resolve; }))
      .mockResolvedValueOnce({ jobId: 'job-3' });

    await mount({});
    const button = generateButton();
    const form = button.form;
    await waitFor(() => expect(button).toBeEnabled());

    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(state.generateImage).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    fireEvent.submit(form);
    expect(state.generateImage).toHaveBeenCalledTimes(1);

    await act(async () => acknowledge({ jobId: 'job-1' }));
    expect(button).toHaveTextContent('Queue');
    expect(button).toBeEnabled();

    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(state.generateImage).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();

    await act(async () => acknowledgeQueued({ jobId: 'job-2' }));
    expect(button).toBeEnabled();
    fireEvent.submit(form);
    expect(state.generateImage).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(button).toBeEnabled());
  });

  it.each([
    { name: 'a ready local render' },
    { name: 'a peer render while the local edit model lacks a source image', arrange: selectEditModel, peer: true },
    { name: 'a peer render while the local backend is disconnected', arrange: () => state.getImageGenStatus.mockImplementation(disconnected), peer: true },
    { name: 'a peer render whose prompt comes from a style while the local cloud backend wants typed text', arrange: () => { state.settings = cloud('codex'); }, text: '', universeStyle: true, peer: true },
    { name: 'a peer render while the saved Runway model is unavailable', arrange: () => { state.settings = cloud('runway', { model: 'gen4_image_turbo' }); }, peer: true },
  ])('enables Generate and submits: $name', async (scenario) => {
    await mount(scenario);
    await waitFor(() => expect(generateButton()).toBeEnabled());

    await submit();

    await waitFor(() => expect(state.generateImage).toHaveBeenCalledTimes(1));
  });

  it.each([
    { name: 'the backend probe is pending', arrange: () => state.getImageGenStatus.mockImplementation(() => new Promise(() => {})), reason: /Checking the image backend/ },
    { name: 'the backend is disconnected', arrange: () => state.getImageGenStatus.mockImplementation(disconnected), reason: /Backend offline/ },
    { name: 'an edit model lacks a source image', arrange: selectEditModel, reason: /needs a source image/ },
    { name: 'a cloud backend wants a prompt', arrange: () => { state.settings = cloud('codex'); }, text: '', reason: /needs a prompt/ },
    { name: 'the saved Runway model is unavailable', arrange: () => { state.settings = cloud('runway', { model: 'gen4_image_turbo' }); }, reason: /available Runway model/ },
    { name: 'a peer render has no prompt', text: '', peer: true, reason: /peer render needs a prompt/ },
  ])('disables Generate and ignores a submit: $name', async (scenario) => {
    await mount(scenario);
    await waitFor(() => {
      expect(generateButton()).toBeDisabled();
      expect(generateButton().title).toMatch(scenario.reason ?? /^$/);
    });

    await submit();

    expect(state.generateImage).not.toHaveBeenCalled();
    expect(state.generateImageMultipart).not.toHaveBeenCalled();
  });
});
