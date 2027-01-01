import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import {
  loadImageGenPage,
  renderImageGenPage,
  resetImageGenMockState,
  state,
} from '../test/imageGenPageMocks.jsx';

await loadImageGenPage();

describe('ImageGen settings close refresh', () => {
  beforeEach(() => resetImageGenMockState());

  it('refreshes Hugging Face token and the selected backend after closing settings', async () => {
    await renderImageGenPage('/media/image?settings=1');
    await waitFor(() => expect(state.getImageGenStatus).toHaveBeenCalled());
    const statusCallsBeforeClose = state.getImageGenStatus.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'Close Media Gen Settings' }));

    await waitFor(() => expect(state.hfTokenRefresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(state.getImageGenStatus).toHaveBeenCalledTimes(statusCallsBeforeClose + 1));
    expect(state.getImageGenStatus).toHaveBeenLastCalledWith('local', 'dev', { silent: true });
  });

  it('ignores an older FLUX.2 status response when a no-signal refresh finishes first', async () => {
    const resolvers = [];
    state.models = [{ id: 'flux2-klein-4b', name: 'FLUX.2 Klein', runner: 'flux2' }];
    state.settings = { imageGen: { mode: 'local', local: { modelId: 'flux2-klein-4b' } } };
    state.getImageGenStatus.mockResolvedValue({
      connected: false,
      mode: 'local',
      reason: 'Runtime unavailable',
      remedy: { kind: 'install-torch-venv', label: 'Install runtime' },
    });
    state.getFlux2Status.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));

    await renderImageGenPage();
    await screen.findByRole('button', { name: 'Install runtime' });
    await waitFor(() => expect(resolvers).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Install runtime' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Complete runtime install' }));
    await waitFor(() => expect(resolvers).toHaveLength(2));

    await act(async () => resolvers[1]({ venvInstalled: true, hfTokenPresent: true }));
    await act(async () => resolvers[0]({ venvInstalled: true, hfTokenPresent: false }));

    expect(screen.queryByLabelText('Hugging Face read token')).not.toBeInTheDocument();
  });

  it('defers getRegenAvailability until a lightbox preview opens', async () => {
    const { getRegenAvailability } = await import('../services/apiImageVideo.js');
    getRegenAvailability.mockClear();
    state.mediaPreviewFactory = ({ preview }) => (
      preview ? <div role="dialog" aria-label={`Preview ${preview.filename}`} /> : null
    );
    state.listImageGalleryPage.mockResolvedValue({
      items: [{ filename: 'recent.png' }],
      total: 1,
      hiddenTotal: 0,
    });

    await renderImageGenPage('/media/image');
    await waitFor(() => expect(state.getImageGenStatus).toHaveBeenCalled());
    expect(getRegenAvailability).not.toHaveBeenCalled();

    await renderImageGenPage('/media/image?preview=image:recent.png');
    await waitFor(() => expect(getRegenAvailability).toHaveBeenCalledTimes(1));
  });
});
