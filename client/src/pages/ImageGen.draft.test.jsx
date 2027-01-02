import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { imageGenModel, loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';

await loadImageGenPage();

const promptBox = () => screen.getByLabelText('Prompt');
const pickedReference = () => state.referenceImagePickerProps?.referenceImages[0];

describe('ImageGen draft', () => {
  beforeEach(() => {
    resetImageGenMockState();
    state.models = [imageGenModel('flux2-klein-4b', { runner: 'flux2' })];
    state.galleryImagePickerFactory = ({ open, onSelect }) => (open
      ? <button type="button" onClick={() => onSelect({ filename: 'example-ref.png' })}>Choose example picture</button>
      : null);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['x'], { type: 'image/png' }) })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the prompt and a picked reference across a remount', async () => {
    const view = await renderImageGenPage();
    fireEvent.change(promptBox(), { target: { value: 'a long direction' } });
    await waitFor(() => expect(pickedReference()).toBeTruthy());
    await act(async () => { state.referenceImagePickerProps.onBrowse(0); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose example picture' })); });
    await waitFor(() => expect(pickedReference().file).toBeTruthy());
    view.unmount();

    state.referenceImagePickerProps = null;
    await renderImageGenPage();
    expect(promptBox().value).toBe('a long direction');
    await waitFor(() => expect(pickedReference()?.file?.name).toBe('example-ref.png'));
    expect(screen.getByText('This is what you had here last time.')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start empty' })); });
    expect(promptBox().value).toBe('');
    expect(pickedReference().file).toBeNull();
  });

  it('leaves the draft out of a handed-over prompt', async () => {
    const view = await renderImageGenPage();
    fireEvent.change(promptBox(), { target: { value: 'my own draft' } });
    view.unmount();

    await renderImageGenPage({
      pathname: '/media/image',
      search: '?film=work-example&filmDraft=draft-example&filmShot=shot-example',
      state: { mediaPrompt: 'the shot prompt' },
    });
    expect(promptBox().value).toBe('the shot prompt');
    expect(screen.queryByRole('button', { name: 'Start empty' })).toBeNull();
  });
});
