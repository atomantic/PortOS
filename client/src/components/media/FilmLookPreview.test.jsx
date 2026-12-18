import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FilmLookPreview from './FilmLookPreview.jsx';
import { filmLookPreset } from '../../lib/filmLook.js';

describe('FilmLookPreview', () => {
  it('supports hover preview label, split before/after compare and live motion preview when controls are shown', () => {
    const { container } = render(
      <FilmLookPreview
        src="/data/images/sample.png"
        alt="Sample"
        look={filmLookPreset('kodak-vision3-500t')}
        previewLabel="Kodak Vision3 500T"
        showControls
      />,
    );
    // Give the img a measurable size so the SVG filter mounts.
    const img = screen.getByTestId('film-look-image');
    Object.defineProperty(img, 'clientWidth', { configurable: true, value: 320 });
    Object.defineProperty(img, 'clientHeight', { configurable: true, value: 180 });
    fireEvent.load(img);

    expect(screen.getByText('Preview: Kodak Vision3 500T')).toBeInTheDocument();

    const split = screen.getByRole('button', { name: 'Split' });
    fireEvent.click(split);
    expect(split).toHaveAttribute('aria-pressed', 'true');
    const slider = screen.getByLabelText('Before and after split position');
    expect(slider).toHaveValue('50');
    fireEvent.change(slider, { target: { value: '70' } });
    expect(screen.getByText('70%')).toBeInTheDocument();
    expect(container.querySelector('[style*="clip-path"]')).not.toBeNull();

    const motion = screen.getByRole('button', { name: 'Motion' });
    fireEvent.click(motion);
    expect(screen.getByRole('button', { name: 'Pause' })).toHaveAttribute('aria-pressed', 'true');
  });
});
