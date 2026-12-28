import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('./useVoiceover.js', () => ({
  default: () => ({ phase: 'idle', capturing: false, take: null, error: null, blocked: null }),
}));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: () => (
    <div>
      <button type="button">Next shot on timeline</button>
      <input aria-label="Script line" />
    </div>
  ),
}));

const { default: VideoEditorWorkspace } = await import('./VideoEditorWorkspace.jsx');

const monitor = { muted: [], solo: null, setSilent: vi.fn(), toggleMute: vi.fn(), toggleSolo: vi.fn() };

describe('VideoEditorWorkspace pointer focus (#27392)', () => {
  it('leaves no control holding the keyboard after a mouse press, so Space cannot press it again', async () => {
    const user = userEvent.setup();
    render(<VideoEditorWorkspace monitor={monitor} recording={{}} />);
    await user.click(screen.getByRole('button', { name: 'Next shot on timeline' }));
    await waitFor(() => expect(document.body).toHaveFocus());
  });

  it('still lets a text field in the dock take the mouse and type a space', async () => {
    const user = userEvent.setup();
    render(<VideoEditorWorkspace monitor={monitor} recording={{}} />);
    const field = screen.getByRole('textbox', { name: 'Script line' });
    await user.click(field);
    await user.type(field, 'a b');
    expect(field).toHaveValue('a b');
  });
});
