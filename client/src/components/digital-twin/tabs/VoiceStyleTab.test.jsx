import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import VoiceStyleTab from './VoiceStyleTab';
import useBusyControlFocus from '../../../hooks/useBusyControlFocus.js';
import { getDigitalTwinTraits, updateDigitalTwinTraits } from '../../../services/apiDigitalTwin.js';
import { pressControl } from '../../../test/pressControl.js';

const { compareSpokenWrittenStyle, getSettings, getActiveProvider } = vi.hoisted(() => ({
  compareSpokenWrittenStyle: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  compareSpokenWrittenStyle,
  getDigitalTwinTraits: vi.fn(),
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
    getDigitalTwinTraits.mockResolvedValue({ traits: null });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const { unmount } = render(<VoiceStyleTab />, { wrapper: MemoryRouter });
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
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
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
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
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
    render(<Page />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await pressControl(user, await screen.findByRole('button', { name: 'Apply to communication profile' }));
    const applied = await screen.findByRole('button', { name: 'Applied' });
    await waitFor(() => expect(applied).toHaveFocus());
    expect(applied).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(updateDigitalTwinTraits).toHaveBeenCalledTimes(1);
  });

  it('shows the saved value beside each suggested one, also after Apply', async () => {
    getDigitalTwinTraits.mockResolvedValue({ traits: { communicationProfile: { formality: 4, verbosity: 6, preferredTone: 'warm' } } });
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', suggestedCommunicationProfile: { formality: 7, verbosity: 6, emojiUsage: 'never', preferredTone: 'direct' } });
    updateDigitalTwinTraits.mockResolvedValue({});
    const user = userEvent.setup();
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    await user.click(screen.getByRole('button', { name: 'Compare' }));
    const suggestion = await screen.findByRole('list', { name: 'Suggested voice profile' });
    const rows = ['Formality: 4 → 7/10', 'Verbosity: 6/10 (no change)', 'Emoji: never', 'Tone: warm → direct'];
    expect(within(suggestion).getAllByRole('listitem').map((row) => row.textContent)).toEqual(rows);
    await user.click(screen.getByRole('button', { name: 'Apply to communication profile' }));
    await screen.findByRole('button', { name: 'Applied' });
    expect(within(suggestion).getAllByRole('listitem').map((row) => row.textContent)).toEqual(rows);
  });

  it('asks before a second Compare drops a suggestion that was not applied, and keeps it when that run fails', async () => {
    compareSpokenWrittenStyle.mockResolvedValueOnce({ summary: 'First result', suggestedCommunicationProfile: { formality: 7 } });
    const user = userEvent.setup();
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    await user.click(screen.getByRole('button', { name: 'Compare' }));
    await screen.findByText('First result');
    compareSpokenWrittenStyle.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Compare' }));
    expect(compareSpokenWrittenStyle).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(compareSpokenWrittenStyle).toHaveBeenCalledTimes(2));
    expect(screen.getByText('First result')).toBeInTheDocument();
  });

  it('says so when the saved values could not be read', async () => {
    getDigitalTwinTraits.mockRejectedValue(new Error('offline'));
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', suggestedCommunicationProfile: { formality: 7 } });
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByText(/saved values could not be read/)).toBeInTheDocument();
    expect(screen.getByText('7/10')).toBeInTheDocument();
  });

  it('shows the shortened-context chip only when the server reports truncation', async () => {
    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [], writtenSource: 'documents', context: { truncated: true, chars: 31_990, limit: 32_000 } });
    const { unmount } = render(<VoiceStyleTab />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByTestId('twin-context-chip')).toHaveTextContent('shortened');
    unmount();

    compareSpokenWrittenStyle.mockResolvedValue({ summary: 'Compared', differences: [], writtenSource: 'documents', context: { truncated: false, chars: 500, limit: 32_000 } });
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
    fireEvent.change(await screen.findByLabelText('Spoken transcript'), { target: { value: TRANSCRIPT } });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await screen.findByText('Compared');
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });

  it('shows the limit in the counter and disables Compare when the transcript or the written sample is over it', async () => {
    render(<VoiceStyleTab />, { wrapper: MemoryRouter });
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
