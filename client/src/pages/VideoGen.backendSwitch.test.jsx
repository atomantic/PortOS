import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

import {
  loadVideoGenPage,
  renderVideoGenPage,
  resetVideoGenMockState,
  state,
  videoGenModel,
  videoGenModelContext,
  videoGenStatus,
} from '../test/videoGenPageMocks.jsx';

const MODEL = videoGenModel('local-model');

await loadVideoGenPage();

describe('VideoGen backend switch — fal.ai/reactor.inc usability', () => {
  beforeEach(() => {
    localStorage.clear();
    resetVideoGenMockState();
    state.getVideoGenModelContext.mockResolvedValue(videoGenModelContext([MODEL]));
  });

  it.each([true, false])('keeps Runway available while other hosted context settles (enabled: %s)', async enabled => {
    const context = Promise.withResolvers();
    state.getVideoGenModelContext.mockReturnValue(context.promise);
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL]));
    await renderVideoGenPage();
    const reservedLane = screen.getByText('Local', { selector: 'button' });
    expect(reservedLane.parentElement).not.toHaveClass('invisible');
    expect(reservedLane.parentElement).not.toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: 'Runway' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'fal.ai' })).toBeNull();

    context.resolve(videoGenModelContext([MODEL], { falEnabled: enabled }));
    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(MODEL.id));
    if (enabled) {
      expect(screen.getByRole('button', { name: 'Local' })).toBe(reservedLane);
      expect(screen.getByRole('button', { name: 'fal.ai' })).toBeVisible();
    } else {
      expect(screen.getByRole('button', { name: 'Local' })).toBe(reservedLane);
      expect(screen.queryByRole('button', { name: 'fal.ai' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Runway' })).toBeVisible();
    }
  });

  // A key configured only via the FAL_KEY/REACTOR_API_KEY env var (no
  // Settings-form entry) still makes the server's isVideoModeUsable() report
  // true — GET /status must reflect that so the switcher appears without the
  // client ever reading `videoGen.fal.apiKey` / `videoGen.reactor.apiKey`
  // off the settings object.
  it('shows fal.ai and reactor.inc once /status reports them usable, with no settings key stored', async () => {
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL], {
      falEnabled: true,
      reactorEnabled: true,
    }));
    await renderVideoGenPage();

    await waitFor(() => expect(screen.getByRole('group', { name: 'Video generation backend' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'fal.ai' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reactor.inc' })).toBeInTheDocument();
  });

  it('keeps Local and Runway Creative available when neither API backend is usable', async () => {
    state.getVideoGenStatus.mockResolvedValue(videoGenStatus([MODEL], {
      falEnabled: false,
      reactorEnabled: false,
    }));
    await renderVideoGenPage();

    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue(MODEL.id));
    const group = screen.getByRole('group', { name: 'Video generation backend' });
    expect([...group.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Local', 'Runway']);
  });
});
