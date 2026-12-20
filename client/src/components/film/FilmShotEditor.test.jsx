import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../../services/apiImageVideo.js', () => ({
  getGalleryImages: vi.fn().mockResolvedValue([]),
  getVideoHistoryByIds: vi.fn().mockResolvedValue([]),
}));

const { default: FilmShotEditor } = await import('./FilmShotEditor.jsx');

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: '', heading: 'door', action: '', takes: [] };
const saved = (review) => ({ name: 'Still', filename: 'door.png', src: '/data/images/door.png', video: false, review });

function renderEditor(choices) {
  return render(<FilmShotEditor shot={shot} scenes={[shot]} choices={choices} shortfalls={new Map()}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditText={vi.fn()} onSave={vi.fn()} />);
}

describe('FilmShotEditor default take (#24803)', () => {
  it('disables Use as default on a rejected saved take and names the fix', () => {
    renderEditor([saved('rejected')]);
    const button = screen.getByRole('button', { name: 'Use as default' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Clear the rejection first to use this take as default.');
  });

  it('enables Use as default once the rejection is cleared', () => {
    renderEditor([saved(null)]);
    expect(screen.getByRole('button', { name: 'Use as default' })).toBeEnabled();
  });
});
