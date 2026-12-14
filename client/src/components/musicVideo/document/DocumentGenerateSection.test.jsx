import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DocumentGenerateSection from './DocumentGenerateSection.jsx';

const { generateMusicVideoMixedMediaDocument, getSettings, getActiveProvider } = vi.hoisted(() => ({
  generateMusicVideoMixedMediaDocument: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...(await importOriginal()),
  generateMusicVideoMixedMediaDocument,
  getMusicVideoMixedMediaCandidate: vi.fn(async () => null),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../NarrativeEventsEditor.jsx', () => ({ default: () => null }));
vi.mock('../VectorMarksPanel.jsx', () => ({ default: () => null }));
vi.mock('../../codeAnimation/FilmStylePicker.jsx', () => ({ default: () => null }));
vi.mock('../CompositionPreviewPlayer.jsx', () => ({ default: () => null }));
vi.mock('../../ui/Toast');

const PROJECT = { id: 'mv-1', composition: { mode: 'document' } };

describe('DocumentGenerateSection', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    generateMusicVideoMixedMediaDocument.mockResolvedValue({ project: PROJECT });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const run = vi.fn(async (_name, fn) => fn());
    const { unmount } = render(
      <DocumentGenerateSection project={PROJECT} doc={null} busy={null} run={run} audioUrl={null} />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Generate mixed-media composition/i }));
    await waitFor(() => expect(generateMusicVideoMixedMediaDocument).toHaveBeenCalledWith(
      'mv-1',
      { providerId: 'llm', model: 'model-a', effort: 'high' },
      { silent: true },
    ));
    unmount();

    generateMusicVideoMixedMediaDocument.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<DocumentGenerateSection project={PROJECT} doc={null} busy={null} run={run} audioUrl={null} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Generate mixed-media composition/i }));
    await waitFor(() => expect(generateMusicVideoMixedMediaDocument).toHaveBeenCalledWith(
      'mv-1',
      {},
      { silent: true },
    ));
  });
});
