import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  loadVideoGenPage, renderVideoGenPage, resetVideoGenMockState, state,
  videoGenModel, videoGenModelContext, videoGenStatus,
} from '../test/videoGenPageMocks.jsx';
import { findEnabledByRole } from '../test/enabledBarrier.js';

const MODEL = videoGenModel('h3-one');

await loadVideoGenPage();

describe('Video Gen Generate single-flight', () => {
  beforeEach(() => {
    resetVideoGenMockState();
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL]));
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL]));
    state.modelStatuses = { [MODEL.id]: { id: MODEL.id, repo: MODEL.repo, cached: true, sizeBytes: 100 } };
  });

  // Two clicks in one tick: React has not committed `generating` between them,
  // so only the synchronous kickoff lock can refuse the second.
  it('a double click on Generate dispatches exactly one render request', async () => {
    state.generateVideo.mockReturnValue(new Promise(() => {}));
    await renderVideoGenPage();
    fireEvent.change(await screen.findByLabelText('Prompt'), { target: { value: 'a fox watches the rain' } });
    const generate = await findEnabledByRole('button', { name: /^Generate$/ });

    act(() => {
      fireEvent.click(generate);
      fireEvent.click(generate);
    });

    await waitFor(() => expect(state.generateVideo).toHaveBeenCalled());
    expect(state.generateVideo).toHaveBeenCalledTimes(1);
  });
});
