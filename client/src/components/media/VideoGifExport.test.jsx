import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VideoGifExport from './VideoGifExport.jsx';
import { request } from '../../services/apiCore';

vi.mock('../../services/apiCore', () => ({ request: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

describe('VideoGifExport', () => {
  it('sends the chosen start time and previews a downloadable GIF, then revokes its temporary URL', async () => {
    const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:example');
    request.mockResolvedValue(new Blob(['GIF89a'], { type: 'image/gif' }));
    const { unmount } = render(<VideoGifExport videoId="history-record" initiallyOpen />);
    fireEvent.change(screen.getByLabelText('Start (seconds)'), { target: { value: '1.25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview GIF' }));
    await screen.findByRole('img', { name: 'Animated GIF preview' });
    expect(request).toHaveBeenCalledWith('/video-gen/history/history-record/gif',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ startSec: 1.25, durationSec: 3, width: 480, fps: 12 }) }));
    expect(screen.getByRole('link', { name: /Download GIF/ })).toHaveAttribute('download', 'portos-loop.gif');
    // A changed range is another GIF: the finished one no longer answers for the fields.
    fireEvent.change(screen.getByLabelText('Start (seconds)'), { target: { value: '2' } });
    expect(screen.queryByRole('link', { name: /Download GIF/ })).toBeNull();
    unmount();
    await waitFor(() => expect(release).toHaveBeenCalledWith('blob:example'));
  });
});
