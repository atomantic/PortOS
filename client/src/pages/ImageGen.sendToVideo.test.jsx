import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';

import { loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';

const STILL = {
  filename: 'example-still.png',
  prompt: 'a lighthouse at dusk',
  width: 1280,
  height: 720,
  musicVideo: { projectId: 'mv-example', sceneId: 'scene-1' },
  filmShot: { workId: 'work-example', draftId: 'draft-example', shotId: 'shot-example' },
};

await loadImageGenPage();

describe('ImageGen Send to Video', () => {
  beforeEach(() => {
    resetImageGenMockState();
    state.listImageGalleryPage.mockResolvedValue({ items: [STILL], total: 1, offset: 0, limit: 20 });
  });

  function expectVideoHandoff() {
    const params = new URLSearchParams(state.locationSearch);
    expect(Object.fromEntries(params)).toEqual({
      sourceImageFile: STILL.filename,
      prompt: STILL.prompt,
      width: '1280',
      height: '720',
      musicVideo: 'mv-example',
      musicVideoShot: 'scene-1',
      film: 'work-example',
      filmDraft: 'draft-example',
      filmShot: 'shot-example',
    });
  }

  it('hands a gallery card still to Video Gen with its Music Video shot, Film shot and size', async () => {
    state.mediaCardFactory = ({ item, onSendToVideo }) => (
      <button type="button" onClick={() => onSendToVideo(item)}>Send {item.filename}</button>
    );
    await renderImageGenPage();

    fireEvent.click(await screen.findByRole('button', { name: `Send ${STILL.filename}` }));

    await waitFor(() => expect(state.locationSearch).toContain('sourceImageFile'));
    expectVideoHandoff();
  });

  it('hands a lightbox still to Video Gen with the same params', async () => {
    state.mediaPreviewFactory = ({ preview, onSendToVideo }) => (
      preview ? <button type="button" onClick={() => onSendToVideo(preview)}>Send preview</button> : null
    );
    await renderImageGenPage(`/media/image?preview=image:${STILL.filename}`);

    fireEvent.click(await screen.findByRole('button', { name: 'Send preview' }));

    await waitFor(() => expect(state.locationSearch).toContain('sourceImageFile'));
    expectVideoHandoff();
  });
});
