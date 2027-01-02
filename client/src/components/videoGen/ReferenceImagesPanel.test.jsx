import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ReferenceImagesPanel from './ReferenceImagesPanel';

const props = () => ({ maxImages: 3, files: [], onAdd: vi.fn(), onBrowse: vi.fn(), onRemove: vi.fn() });

describe('ReferenceImagesPanel', () => {
  it('counts the input image toward the ceiling and stops adding at maxImages - 1 rows', () => {
    const { rerender } = render(<ReferenceImagesPanel {...props()} files={['a.png']} />);
    expect(screen.getByText('2/3 incl. input image')).toBeTruthy();
    expect(screen.getByRole('button', { name: /add reference image/i }).disabled).toBe(false);
    rerender(<ReferenceImagesPanel {...props()} files={['a.png', 'b.png']} />);
    expect(screen.getByRole('button', { name: /add reference image/i }).disabled).toBe(true);
  });

  it('marks the one-off uploads past the per-clip limit, which the request leaves out', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ref');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const files = Array.from({ length: 9 }, (_, i) => new File(['x'], `ref-${i}.png`, { type: 'image/png' }));
    const { unmount } = render(<ReferenceImagesPanel {...props()} maxImages={11} files={files} />);
    expect(screen.getAllByText('Not sent: one clip takes 8 one-off uploads')).toHaveLength(1);
    unmount();
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  });

  it('offers clip and voice rows only up to the model ceilings and routes their handlers', () => {
    const p = { ...props(), maxVideos: 1, videoIds: [''], history: [{ id: 'v1', prompt: 'a prior render' }],
      onAddVideo: vi.fn(), onPickVideo: vi.fn(), onRemoveVideo: vi.fn(),
      maxAudios: 1, audioFiles: [], onAddAudio: vi.fn(), onRemoveAudio: vi.fn() };
    render(<ReferenceImagesPanel {...p} />);
    expect(screen.getByRole('button', { name: /add reference clip/i }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reference clip 1'), { target: { value: 'v1' } });
    expect(p.onPickVideo).toHaveBeenCalledWith(0, 'v1');
    const file = new File(['x'], 'voice.wav', { type: 'audio/wav' });
    fireEvent.change(document.getElementById('reference-audio-input'), { target: { files: [file] } });
    expect(p.onAddAudio).toHaveBeenCalledWith(file);
  });

  it('keeps older loaded renders visible and selectable beyond the first fifty clips', () => {
    const history = Array.from({ length: 60 }, (_, index) => ({ id: `v${index + 1}`, prompt: `Prior render ${index + 1}` }));
    const onPickVideo = vi.fn();
    render(<ReferenceImagesPanel {...props()} maxVideos={1} videoIds={['v60']} history={history} onPickVideo={onPickVideo} />);
    const select = screen.getByLabelText('Reference clip 1');
    expect(select.value).toBe('v60');
    expect(screen.getByRole('option', { name: 'Prior render 60' }).selected).toBe(true);
    fireEvent.change(select, { target: { value: 'v51' } });
    expect(onPickVideo).toHaveBeenCalledWith(0, 'v51');
  });

  it('shows a resumed clip outside the loaded history and lets the user clear it', () => {
    const onPickVideo = vi.fn();
    render(<ReferenceImagesPanel {...props()} maxVideos={1} videoIds={['older-selected-clip']} history={[{ id: 'recent', prompt: 'Recent render' }]} onPickVideo={onPickVideo} />);
    const select = screen.getByLabelText('Reference clip 1');
    expect(select.value).toBe('older-selected-clip');
    expect(screen.getByRole('option', { name: /older-selected-clip.*not in loaded history/i }).selected).toBe(true);
    expect(onPickVideo).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: '' } });
    expect(onPickVideo).toHaveBeenCalledWith(0, '');
  });

  it('numbers rows after the input image and routes pick/remove by row index', () => {
    const p = props();
    render(<ReferenceImagesPanel {...p} files={['a.png', '']} />);
    fireEvent.click(screen.getByRole('button', { name: /Reference image 3 — pick from gallery/ }));
    expect(p.onBrowse).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Remove reference image 2' }));
    expect(p.onRemove).toHaveBeenCalledWith(0);
  });

  it('supports uploading one-off reference images for a video and revokes preview URLs on unmount', () => {
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ref-upload');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const upload = new File(['x'], 'party.png', { type: 'image/png' });
      const onUpload = vi.fn();
      const onUploadFiles = vi.fn();
      const { container, unmount } = render(
        <ReferenceImagesPanel {...props()} files={[upload]} onUpload={onUpload} onUploadFiles={onUploadFiles} />,
      );
      expect(screen.getByAltText('Reference image 2')).toHaveAttribute('src', 'blob:ref-upload');
      expect(screen.getByText(/Uploaded for this video only/i)).toBeTruthy();

      const fileInputs = container.querySelectorAll('input[type="file"]');
      const replacement = new File(['y'], 'hero.png', { type: 'image/png' });
      fireEvent.change(fileInputs[0], { target: { files: [replacement] } });
      expect(onUpload).toHaveBeenCalledWith(0, replacement);

      fireEvent.change(fileInputs[1], { target: { files: [replacement] } });
      expect(onUploadFiles).toHaveBeenCalledWith([replacement]);

      unmount();
      expect(revokeSpy).toHaveBeenCalledWith('blob:ref-upload');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});
