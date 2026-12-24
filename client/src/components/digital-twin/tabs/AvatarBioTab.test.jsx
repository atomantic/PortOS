import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getAvatarBio: vi.fn(),
  polishAvatarBio: vi.fn(),
}));
const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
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
vi.mock('../../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn(async () => true) }));

import AvatarBioTab from './AvatarBioTab';
import { getAvatarBio, polishAvatarBio } from '../../../services/apiDigitalTwin.js';
import { pressControl } from '../../../test/pressControl.js';

const BIO = {
  combined: 'Combined bio',
  sections: { whoIAm: 'Identity text', howISpeak: 'Speech text', whatIKnow: 'Knowledge text' },
};

const renderTab = () => render(<MemoryRouter><AvatarBioTab /></MemoryRouter>);

describe('AvatarBioTab draft load failure', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getAvatarBio.mockResolvedValue(BIO);
    polishAvatarBio.mockResolvedValue({ content: '## Who I Am\nMe', tokenEstimate: 10 });
  });

  it('shows a retryable error in place of the Draft when the bio read fails', async () => {
    getAvatarBio.mockRejectedValueOnce(new Error('bio offline'));
    renderTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Could not load avatar bio draft.*bio offline/i);
    expect(screen.queryByText('Draft')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Identity text')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says that the refined reply could not be read', async () => {
    polishAvatarBio.mockResolvedValue({ error: 'Failed to parse', rawResponse: 'not JSON' });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Refine with AI' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The model response could not be parsed');
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const { unmount } = renderTab();
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Refine with AI/i }));
    await screen.findByText('Refined bio');
    expect(polishAvatarBio).toHaveBeenCalledWith({ length: 'persona', providerId: 'llm', model: 'model-a', effort: 'high' }, { silent: true });
    unmount();

    polishAvatarBio.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    renderTab();
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Refine with AI/i }));
    await screen.findByText('Refined bio');
    expect(polishAvatarBio).toHaveBeenCalledWith({ length: 'persona' }, { silent: true });
  });

  it('shows the context chip only when the polish response reports truncation', async () => {
    polishAvatarBio.mockResolvedValueOnce({
      content: '## Who I Am\nMe',
      tokenEstimate: 10,
      context: { truncated: true, chars: 11980, limit: 12000 },
    });
    const { unmount } = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Refine with AI/i }));
    await screen.findByText('Refined bio');
    expect(screen.getByTestId('twin-context-chip')).toHaveTextContent('11,980 of the 12,000-character limit');
    unmount();

    polishAvatarBio.mockResolvedValueOnce({
      content: '## Who I Am\nMe',
      tokenEstimate: 10,
      context: { truncated: false, chars: 100, limit: 12000 },
    });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Refine with AI/i }));
    await screen.findByText('Refined bio');
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
  });
});

it('keeps focus on the chosen length and the old draft uncopyable until the new one arrives', async () => {
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  let arrive;
  getAvatarBio.mockResolvedValue(BIO).mockResolvedValueOnce(BIO).mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
  const user = userEvent.setup();
  renderTab();
  await pressControl(user, await screen.findByRole('button', { name: 'Blurb' }));
  expect(screen.getByRole('button', { name: 'Blurb' })).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Copy all' })).toBeDisabled();
  await act(async () => { arrive({ ...BIO, sections: { ...BIO.sections, whoIAm: 'Short identity' } }); });
  expect(screen.getByText('Short identity')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Copy all' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Blurb' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Persona' }));
  expect(screen.getByRole('button', { name: 'Persona' })).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Persona' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: 'Blurb' })).toHaveAttribute('aria-pressed', 'false');
});

describe('a refined bio that was not copied (#26856)', () => {
  const QUESTION = 'Discard the refined bio that you did not copy?';
  const refine = () => screen.getByRole('button', { name: 'Refine with AI' });
  const renderRefined = async (user) => {
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    getAvatarBio.mockResolvedValue(BIO);
    polishAvatarBio.mockReset().mockResolvedValueOnce({ content: 'First text', tokenEstimate: 10 });
    render(
      <MemoryRouter initialEntries={['/bio']}>
        <Link to="/other">Leave</Link>
        <Routes><Route path="/bio" element={<AvatarBioTab />} /><Route path="/other" element={<p>Other page</p>} /></Routes>
      </MemoryRouter>
    );
    await screen.findByText('Draft');
    await user.click(refine());
    await screen.findByText('First text');
  };

  it('asks before another length or page drops it, and not once it is copied', async () => {
    const user = userEvent.setup();
    await renderRefined(user);
    await user.click(screen.getByRole('button', { name: 'Persona' }));
    expect(screen.queryByText(QUESTION)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Blurb' }));
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByRole('button', { name: 'Persona' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(screen.queryByText('Other page')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Keep it' }));

    await user.click(screen.getByRole('button', { name: 'Copy the refined bio' }));
    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
  });

  it.each([
    ['fails', () => polishAvatarBio.mockRejectedValueOnce(new Error('offline'))],
    ['cannot be read', () => polishAvatarBio.mockResolvedValueOnce({ error: 'Failed to parse', rawResponse: 'x' })],
  ])('asks before a second run, and keeps the text when that run %s', async (_how, arrange) => {
    const user = userEvent.setup();
    await renderRefined(user);
    arrange();
    await user.click(refine());
    expect(polishAvatarBio).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(polishAvatarBio).toHaveBeenCalledTimes(2);
    expect(screen.getByText('First text')).toBeInTheDocument();
    polishAvatarBio.mockResolvedValueOnce({ content: 'Second text', tokenEstimate: 10 });
    await user.click(refine());
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Second text')).toBeInTheDocument();
    expect(screen.queryByText('First text')).toBeNull();
  });
});
