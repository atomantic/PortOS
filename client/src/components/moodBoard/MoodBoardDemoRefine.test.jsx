import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { mockGetSettings, mockGetActiveProvider, mockRefine, mockPreview } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockGetActiveProvider: vi.fn(),
  mockRefine: vi.fn(),
  mockPreview: vi.fn(),
}));

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: (...args) => mockGetSettings(...args),
}));
vi.mock('../../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: (...args) => mockGetActiveProvider(...args),
}));
vi.mock('../../services/apiMoodBoard.js', () => ({
  refineMoodBoardTaste: (...args) => mockRefine(...args),
  previewMoodBoardTasteRefine: (...args) => mockPreview(...args),
}));
vi.mock('../ui/Toast');
vi.mock('../imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect }) => (open
    ? <button type="button" onClick={() => onSelect({ filename: 'ref.png', previewUrl: '/data/images/ref.png' })}>Use ref.png</button>
    : null),
}));

import MoodBoardDemoRefine from './MoodBoardDemoRefine';

const board = {
  id: 'mb-1',
  taste: { demoHtml: '<p>demo</p>', extractedAt: '2026-12-01T00:00:00.000Z' },
  items: [
    { id: 'p1', type: 'image', mediaKey: 'image:one.png', caption: 'bezel' },
    { id: 'p2', type: 'image', mediaKey: 'image:two.png' },
    { id: 'remote', type: 'image', imageUrl: 'https://example.com/x.png' },
    { id: 'note', type: 'text', text: 'warm' },
  ],
};

beforeEach(() => {
  mockRefine.mockReset();
  mockPreview.mockReset();
  mockGetSettings.mockResolvedValue({});
  mockGetActiveProvider.mockResolvedValue({ id: 'example-claude-tui', name: 'Claude TUI' });
  mockPreview.mockResolvedValue({
    sentPrompt: 'PortOS task\n\nKeep the bezel', promptAdditions: [{ id: 'refine-task', label: 'Refine task', text: 'PortOS task' }],
    imageDelivery: 'files', provider: { name: 'Claude TUI' }, images: [],
  });
});

describe('MoodBoardDemoRefine', () => {
  it('sends the fixed default model on the picked pins, reference image, and instructions', async () => {
    const onBoardChange = vi.fn();
    const onDone = vi.fn();
    mockGetSettings.mockResolvedValue({
      defaultModel: { mode: 'fixed', providerId: 'example-claude-tui', model: 't', effort: 'high' },
    });
    mockRefine.mockResolvedValue({ ...board, taste: { ...board.taste, demoHtml: '<p>new</p>' } });
    render(<MoodBoardDemoRefine board={board} onBoardChange={onBoardChange} onDone={onDone} />);

    expect(await screen.findByRole('button', { name: /Default model: Claude TUI · t · high/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pin 3/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Pin 1: bezel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Pick or upload' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use ref.png' }));
    await userEvent.type(screen.getByLabelText('Instructions'), 'Keep the bezel');

    await waitFor(() => expect(mockPreview).toHaveBeenLastCalledWith({
      boardId: 'mb-1', providerId: 'example-claude-tui', itemIds: ['p1'], instructions: 'Keep the bezel', referenceImage: 'ref.png',
    }, { silent: true }));
    expect(await screen.findByText(/opens the images as files/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ Refine task' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Refine demo' }));
    await waitFor(() => expect(onBoardChange).toHaveBeenCalled());
    expect(mockRefine).toHaveBeenCalledWith('mb-1', expect.objectContaining({
      providerId: 'example-claude-tui', model: 't', effort: 'high', itemIds: ['p1'], instructions: 'Keep the bezel', referenceImage: 'ref.png',
    }), { silent: true });
    expect(onDone).toHaveBeenCalled();
  });

  it('sends no provider in Auto mode', async () => {
    mockRefine.mockResolvedValue({ ...board, taste: { ...board.taste, demoHtml: '<p>new</p>' } });
    render(<MoodBoardDemoRefine board={board} onBoardChange={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Instructions'), 'Warmer tones');
    await userEvent.click(screen.getByRole('button', { name: 'Refine demo' }));
    await waitFor(() => expect(mockRefine).toHaveBeenCalled());
    expect(mockRefine.mock.calls[0][1]).not.toHaveProperty('providerId');
  });

  it('keeps Refine off until there are instructions', async () => {
    render(<MoodBoardDemoRefine board={board} onBoardChange={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refine demo' })).toBeDisabled();
    expect(mockPreview).not.toHaveBeenCalled();
  });
});
