import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import {
  loadVideoGenPage, renderVideoGenPage, resetVideoGenMockState, state, videoGenModel, videoGenModelContext, videoGenStatus,
} from '../test/videoGenPageMocks.jsx';
import { lastEventSource } from '../test/mockEventSource';

vi.mock('../components/imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect }) => (open
    ? <button type="button" onClick={() => onSelect({ filename: 'example-ref.png' })}>Choose example picture</button>
    : null),
}));

await loadVideoGenPage();

const promptBox = () => screen.getByLabelText('Prompt');
const typePrompt = (value) => fireEvent.change(promptBox(), { target: { value } });

async function mount(entry) {
  const view = await renderVideoGenPage(entry);
  await screen.findByRole('button', { name: 'Add reference image' });
  return view;
}

describe('VideoGen draft', () => {
  beforeEach(() => {
    resetVideoGenMockState();
    const models = [videoGenModel('refs', { supportedModes: ['text', 'image'], maxReferenceImages: 3 })];
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus(models));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext(models));
  });

  it('keeps the prompt and a picked reference across a remount, and Start empty clears both', async () => {
    let view = await mount();
    typePrompt('a long direction');
    fireEvent.click(screen.getByRole('button', { name: 'Add reference image' }));
    fireEvent.click(screen.getByRole('button', { name: /^Reference image 2/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose example picture' }));
    view.unmount();

    view = await mount();
    expect(promptBox().value).toBe('a long direction');
    expect(screen.getByRole('img', { name: 'Reference image 2' }).getAttribute('src')).toBe('/data/images/example-ref.png');
    expect(screen.getByText('This is what you had here last time.')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start empty' })); });
    expect(promptBox().value).toBe('');
    expect(screen.queryByRole('img', { name: 'Reference image 2' })).toBeNull();
    view.unmount();

    await mount();
    expect(promptBox().value).toBe('');
    expect(screen.queryByRole('button', { name: 'Start empty' })).toBeNull();
  });

  it('shows a Film shot prompt, not the draft', async () => {
    const view = await mount();
    typePrompt('my own draft');
    view.unmount();

    await mount({
      pathname: '/media/video',
      search: '?film=work-example&filmDraft=draft-example&filmShot=shot-example',
      state: { mediaPrompt: 'the shot prompt' },
    });
    expect(promptBox().value).toBe('the shot prompt');
    expect(screen.queryByRole('button', { name: 'Start empty' })).toBeNull();
  });

  it('keeps edits to a Send to Video prompt after a reload of the current address', async () => {
    const view = await mount('/media/video?prompt=as%20sent&sourceImageFile=example-still.png');
    await waitFor(() => expect(state.locationSearch).toBe('?sourceImageFile=example-still.png'));
    typePrompt('as sent, then improved');
    const address = `/media/video${state.locationSearch}`;
    view.unmount();

    await mount(address);
    expect(promptBox().value).toBe('as sent, then improved');
  });

  it('keeps text typed since a running job was sent when the page resumes it', async () => {
    const view = await mount();
    typePrompt('the next clip');
    view.unmount();

    state.activeJob = { jobId: 'resumed-job', status: 'running', params: { mode: 'text', prompt: 'the sent clip' } };
    await mount();
    await waitFor(() => expect(lastEventSource()?.url).toContain('resumed-job'));
    expect(promptBox().value).toBe('the next clip');
  });

  it('works as before when browser storage is blocked', async () => {
    const blocked = () => { throw new Error('blocked'); };
    const spies = [localStorage, sessionStorage].flatMap((storage) => [
      vi.spyOn(storage, 'setItem').mockImplementation(blocked),
      vi.spyOn(storage, 'getItem').mockImplementation(blocked),
    ]);
    await mount('/media/video?prompt=as%20sent');
    expect(promptBox().value).toBe('as sent');
    expect(state.locationSearch).toBe('?prompt=as%20sent');
    spies.forEach((spy) => spy.mockRestore());
  });
});
