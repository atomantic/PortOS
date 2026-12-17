import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn() }));

import MoodBoardPicker from './MoodBoardPicker.jsx';
import { listMoodBoardNames } from '../../services/apiMoodBoard.js';

afterEach(cleanup);

describe('MoodBoardPicker', () => {
  it('does not call a saved board "not found" while loading or after a failed read', async () => {
    listMoodBoardNames.mockRejectedValueOnce(new Error('boards unreadable'));
    listMoodBoardNames.mockResolvedValueOnce([{ id: 'mb-1', name: 'Neon' }]);
    render(<MoodBoardPicker id="mb" value="mb-1" onChange={vi.fn()} />);
    expect(screen.queryByText(/not found/)).toBeNull();
    expect(await screen.findByRole('alert')).toHaveTextContent(/boards unreadable/);
    expect(screen.queryByText(/not found/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'Neon' })).toBeInTheDocument();
    expect(screen.queryByText(/not found/)).toBeNull();
  });

  it('flags a saved board only once the list has loaded without it', async () => {
    listMoodBoardNames.mockResolvedValueOnce([{ id: 'mb-1', name: 'Neon' }]);
    render(<MoodBoardPicker id="mb" value="mb-gone" onChange={vi.fn()} />);
    expect(await screen.findByText('mb-gone (not found)')).toBeInTheDocument();
  });
});
