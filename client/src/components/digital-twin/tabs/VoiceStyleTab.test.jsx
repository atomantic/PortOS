import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VoiceStyleTab from './VoiceStyleTab';
import useBusyControlFocus from '../../../hooks/useBusyControlFocus.js';
import { updateDigitalTwinTraits } from '../../../services/apiDigitalTwin.js';
import { pressControl } from '../../../test/pressControl.js';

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
vi.mock('../../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../../ui/Toast');

const TRANSCRIPT = 'This is a spoken transcript long enough to exceed the one hundred character minimum threshold for style comparison.';

describe('VoiceStyleTab', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [] });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const { unmount } = render(<VoiceStyleTab />);
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(compareSpokenWrittenStyle).toHaveBeenCalledWith(
      { spokenTranscript: TRANSCRIPT, providerId: 'llm', model: 'model-a', effort: 'high' },
      { silent: true },
    ));
    unmount();

    compareSpokenWrittenStyle.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<VoiceStyleTab />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(compareSpokenWrittenStyle).toHaveBeenCalledWith(
      { spokenTranscript: TRANSCRIPT },
      { silent: true },
    ));
  });

  it('says that the reply could not be read', async () => {
    compareSpokenWrittenStyle.mockResolvedValue({ error: 'Failed to parse', rawResponse: 'not JSON' });
    render(<VoiceStyleTab />);
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The model response could not be parsed');
  });

  it('applies the voice profile once and keeps the keyboard on the button', async () => {
    // `App` mounts the hook for every page.
    const Page = () => { useBusyControlFocus(); return <VoiceStyleTab />; };
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', suggestedCommunicationProfile: { formality: 3 } });
    updateDigitalTwinTraits.mockResolvedValue({});
    const user = userEvent.setup();
    render(<Page />);
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await pressControl(user, await screen.findByRole('button', { name: 'Apply to communication profile' }));
    const applied = await screen.findByRole('button', { name: 'Applied' });
    await waitFor(() => expect(applied).toHaveFocus());
    expect(applied).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(updateDigitalTwinTraits).toHaveBeenCalledTimes(1);
  });

  it('shows the shortened-context chip only when the server reports truncation', async () => {
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [], writtenSource: 'documents', context: { truncated: true, chars: 31_990, limit: 32_000 } });
    const { unmount } = render(<VoiceStyleTab />);
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByTestId('twin-context-chip')).toHaveTextContent('shortened');
    unmount();

    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [], writtenSource: 'documents', context: { truncated: false, chars: 500, limit: 32_000 } });
    render(<VoiceStyleTab />);
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await screen.findByText('Compared');
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });

  it('shows the limit in the counter and disables Compare when the transcript or the written sample is over it', async () => {
    render(<VoiceStyleTab />);
    const spoken = await screen.findByLabelText('Spoken transcript');
    fireEvent.change(spoken, { target: { value: 'x'.repeat(32_000) } });
    expect(screen.getByText(/32,000 \/ 32,000 characters/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeEnabled();

    fireEvent.change(spoken, { target: { value: 'x'.repeat(32_001) } });
    expect(screen.getByText(/32,001 \/ 32,000 characters.*over the limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();

    fireEvent.change(spoken, { target: { value: TRANSCRIPT } });
    expect(screen.getByRole('button', { name: 'Compare' })).toBeEnabled();
    // The "--- Written Sample 1 ---" header counts toward the limit, as the server joins it.
    fireEvent.change(screen.getByLabelText(/Written sample/), { target: { value: 'x'.repeat(31_990) } });
    expect(screen.getByText(/over the limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();

    // The per-sample cap applies before the joined limit.
    fireEvent.change(screen.getByLabelText(/Written sample/), { target: { value: 'x'.repeat(20_000) } });
    expect(screen.getByRole('button', { name: 'Compare' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/Written sample/), { target: { value: 'x'.repeat(20_001) } });
    expect(screen.getByText(/20,001 \/ 20,000 characters/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();
  });
});
