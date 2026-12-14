import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PublishCopyCard from './PublishCopyCard.jsx';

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

const PROJECT = { id: 'mv-1', name: 'Test Song', publishKit: {} };

describe('PublishCopyCard', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: '' }));
    const publishKit = { drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(async () => true) };
    const { unmount } = render(
      <PublishCopyCard project={PROJECT} publishKit={publishKit} enabledTargets={['youtube']} />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/i }));
    await waitFor(() => expect(publishKit.draftCopy).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'llm', model: 'model-a' }),
      expect.any(Function),
    ));
    unmount();

    publishKit.draftCopy.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<PublishCopyCard project={PROJECT} publishKit={publishKit} enabledTargets={['youtube']} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Draft copy/i }));
    await waitFor(() => expect(publishKit.draftCopy).toHaveBeenCalledTimes(1));
    expect(publishKit.draftCopy.mock.calls[0][0]).not.toHaveProperty('providerId');
    expect(publishKit.draftCopy.mock.calls[0][0]).not.toHaveProperty('model');
  });
});
