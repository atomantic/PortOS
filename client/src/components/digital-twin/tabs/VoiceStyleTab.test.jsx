import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceStyleTab from './VoiceStyleTab';

const { compareSpokenWrittenStyle, getSettings, getActiveProvider } = vi.hoisted(() => ({
  compareSpokenWrittenStyle: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  compareSpokenWrittenStyle,
  updateDigitalTwinTraits: vi.fn(),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../../ui/Toast');

const TRANSCRIPT = 'This is a spoken transcript long enough to exceed the one hundred character minimum threshold for style comparison.';

describe('VoiceStyleTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({});
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [] });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    getSettings.mockResolvedValue({
      defaultModel: { mode: 'fixed', providerId: 'llm', model: 'model-a', effort: '' },
    });
    const { unmount } = render(<VoiceStyleTab />);
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(compareSpokenWrittenStyle).toHaveBeenCalledWith(
      { spokenTranscript: TRANSCRIPT, providerId: 'llm', model: 'model-a' },
      { silent: true },
    ));
    unmount();

    compareSpokenWrittenStyle.mockClear();
    getSettings.mockResolvedValue({});
    render(<VoiceStyleTab />);
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(compareSpokenWrittenStyle).toHaveBeenCalledWith(
      { spokenTranscript: TRANSCRIPT },
      { silent: true },
    ));
  });
});
