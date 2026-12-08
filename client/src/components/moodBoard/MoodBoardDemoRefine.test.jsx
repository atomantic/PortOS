import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { mockProviders, mockRefine, mockPreview } = vi.hoisted(() => ({
  mockProviders: vi.fn(),
  mockRefine: vi.fn(),
  mockPreview: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => ({ getProviders: (...args) => mockProviders(...args) }));
vi.mock('../../services/apiMoodBoard.js', () => ({
  refineMoodBoardTaste: (...args) => mockRefine(...args),
  previewMoodBoardTasteRefine: (...args) => mockPreview(...args),
}));
vi.mock('../ui/Toast');
vi.mock('../ProviderModelSelector', () => ({
  default: ({ providers, selectedProviderId, onProviderChange }) => (
    <select aria-label="Provider" value={selectedProviderId} onChange={(event) => onProviderChange(event.target.value)}>
      {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.id}</option>)}
    </select>
  ),
}));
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
  mockProviders.mockResolvedValue({ activeProvider: 'example-api', providers: [
    { id: 'example-api', enabled: true, type: 'api', defaultModel: 'm', models: ['m'] },
    { id: 'example-claude-tui', enabled: true, type: 'tui', command: 'claude', defaultModel: 't', models: ['t'] },
    { id: 'example-off', enabled: false, type: 'cli', command: 'claude', defaultModel: 'x', models: ['x'] },
  ] });
  mockPreview.mockResolvedValue({
    sentPrompt: 'PortOS task\n\nKeep the bezel', promptAdditions: [{ id: 'refine-task', label: 'Refine task', text: 'PortOS task' }],
    imageDelivery: 'files', provider: { name: 'Claude TUI' }, images: [],
  });
});

describe('MoodBoardDemoRefine', () => {
  it('runs a TUI provider on the picked pins, reference image, and instructions', async () => {
    const onBoardChange = vi.fn();
    const onDone = vi.fn();
    mockRefine.mockResolvedValue({ ...board, taste: { ...board.taste, demoHtml: '<p>new</p>' } });
    render(<MoodBoardDemoRefine board={board} onBoardChange={onBoardChange} onDone={onDone} />);

    const select = await screen.findByRole('combobox', { name: 'Provider' });
    await waitFor(() => expect(screen.getAllByRole('option').map((option) => option.value)).toEqual(['example-api', 'example-claude-tui']));
    await userEvent.selectOptions(select, 'example-claude-tui');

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
      providerId: 'example-claude-tui', itemIds: ['p1'], instructions: 'Keep the bezel', referenceImage: 'ref.png',
    }), { silent: true });
    expect(onDone).toHaveBeenCalled();
  });

  it('keeps Refine off until there are instructions', async () => {
    render(<MoodBoardDemoRefine board={board} onBoardChange={vi.fn()} />);
    await screen.findByRole('combobox', { name: 'Provider' });
    expect(screen.getByRole('button', { name: 'Refine demo' })).toBeDisabled();
    expect(mockPreview).not.toHaveBeenCalled();
  });
});
