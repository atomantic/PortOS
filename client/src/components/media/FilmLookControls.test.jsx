import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FilmLookControls from './FilmLookControls.jsx';
import { filmLookPreset } from '../../lib/filmLook.js';

describe('FilmLookControls', () => {
  it('keeps the current renderer version when a controlled look replaces an older strength anchor', () => {
    const onChange = vi.fn();
    const { rerender } = render(<FilmLookControls look={{ version: 1, halation: 0.3 }} onChange={onChange} />);
    rerender(<FilmLookControls look={{ version: 2, halation: 0.3 }} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(/Strength/), { target: { value: '0.5' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ version: 2, halation: 0.15 }));
  });
  it('applies a preset as a whole saved look, names each control in photography terms and writes the look as prompt words', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(<FilmLookControls look={null} onChange={onChange} onCommit={onCommit} />);
    expect(screen.getByTestId('film-look-words')).toHaveTextContent(/Move a control/);

    fireEvent.click(screen.getByRole('button', { name: 'Polaroid' }));
    const polaroid = filmLookPreset('polaroid');
    expect(onChange).toHaveBeenLastCalledWith(polaroid);
    expect(onCommit).toHaveBeenLastCalledWith(polaroid);
  });

  it('edits a CRT mask type and shows the phosphor pitch in pixels', () => {
    const onCommit = vi.fn();
    const crt = filmLookPreset('crt');
    render(<FilmLookControls look={crt} onCommit={onCommit} />);
    expect(screen.getByText('12 px')).toBeInTheDocument();
    const type = screen.getByRole('combobox', { name: 'Mask type' });
    expect(type).toHaveValue('dot');
    fireEvent.change(type, { target: { value: 'aperture-grille' } });
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ maskType: 'aperture-grille', phosphorMask: crt.phosphorMask, preset: 'custom' }));
  });

  it('shows the historic scanline pitch and lets a shot opt into a coarser raster and 4:3 matte', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    const editor = (look) => <FilmLookControls look={look} onChange={onChange} onCommit={onCommit} />;
    const { rerender } = render(editor(filmLookPreset('crt')));
    const pitch = screen.getByLabelText(/Scanline pitch/);
    expect(pitch).toHaveValue('4');
    const aperture = screen.getByLabelText(/4:3 tube aperture/);
    expect(aperture).toHaveValue('0');
    fireEvent.change(pitch, { target: { value: '12' } });
    rerender(editor(onChange.mock.calls.at(-1)[0]));
    fireEvent.change(aperture, { target: { value: '1' } });
    rerender(editor(onChange.mock.calls.at(-1)[0]));
    fireEvent.pointerUp(aperture);
    expect(onCommit).toHaveBeenLastCalledWith(expect.objectContaining({ scanPitch: 12, tubeAperture: 1, preset: 'custom' }));
  });

  it('streams slider moves without saving, saves on release, and reveals a tint only once its effect is on', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    const { rerender } = render(<FilmLookControls look={filmLookPreset('none')} onChange={onChange} onCommit={onCommit} />);
    expect(screen.queryByLabelText(/Halation color/)).toBeNull();

    const halation = screen.getByLabelText(/^Halation halation · highlight bloom$/);
    fireEvent.change(halation, { target: { value: '0.7' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ halation: 0.7, preset: 'custom' }));
    expect(onCommit).not.toHaveBeenCalled();

    const live = onChange.mock.calls.at(-1)[0];
    rerender(<FilmLookControls look={live} onChange={onChange} onCommit={onCommit} />);
    fireEvent.pointerUp(screen.getByLabelText(/^Halation halation · highlight bloom$/));
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ halation: 0.7 }));
    expect(screen.getByLabelText(/Halation color/)).toBeInTheDocument();
    expect(screen.getByTestId('film-look-words')).toHaveTextContent(/halation/);
  });

  it('filters stock categories, switches between visual preview tiles and compact chips, and previews presets on hover', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(<FilmLookControls look={null} previewSrc="/data/images/sample.png" onPreview={onPreview} onCommit={onCommit} />);

    // Defaults to visual preview cards; hovering streams a live preview look and label.
    const vision250 = screen.getByRole('button', { name: 'Kodak Vision3 250D' });
    expect(screen.getByRole('button', { name: 'Previews' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.pointerEnter(vision250);
    expect(onPreview).toHaveBeenLastCalledWith(filmLookPreset('kodak-vision3-250d'), 'Kodak Vision3 250D');
    fireEvent.pointerLeave(vision250);
    expect(onPreview).toHaveBeenLastCalledWith(null, null);

    // Category filter narrows to Super 8 cameras and hides 35mm stocks.
    fireEvent.click(screen.getByRole('button', { name: 'Super 8 Cameras' }));
    expect(screen.queryByRole('button', { name: 'Kodak Vision3 250D' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Super 8 Tri-X B&W' })).toBeInTheDocument();

    // Switching to Chips view stays interactive and reveals v3 modifiers when a stock is applied.
    fireEvent.click(screen.getByRole('button', { name: 'Chips' }));
    expect(screen.getByRole('button', { name: 'Chips' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Super 8 Tri-X B&W' }));
    expect(onCommit).toHaveBeenLastCalledWith(filmLookPreset('super8-trix'));
  });
});
