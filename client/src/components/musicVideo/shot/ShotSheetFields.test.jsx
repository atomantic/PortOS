import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ShotSheetFields from './ShotSheetFields.jsx';

const scene = { sceneId: 'a', shotSheet: { notes: 'Old note' } };
const renderFields = (onChange = vi.fn()) => ({ onChange, ...render(<ShotSheetFields project={{ cameras: [] }} scene={scene} onChange={onChange} />) });

describe('ShotSheetFields', () => {
  // Catches Escape or Close shot discarding a typed field: the drawer unmounts it without a blur.
  it('saves a typed field when the drawer closes before the field blurs', () => {
    const { onChange, unmount } = renderFields();
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'She rides away' } });
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'Wide shot' } });
    unmount();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledWith({ shotSheet: { notes: 'Old note', action: 'She rides away' } });
    expect(onChange).toHaveBeenCalledWith({ shotSheet: { notes: 'Old note', view: 'Wide shot' } });
  });

  // Catches a double save when a blur and the unmount both see the same pending text.
  it('saves once when the field blurs and then unmounts', () => {
    const { onChange, unmount } = renderFields();
    const notes = screen.getByLabelText('Notes');
    fireEvent.change(notes, { target: { value: 'New note' } });
    fireEvent.blur(notes);
    unmount();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('saves nothing on unmount when nothing changed', () => {
    const { onChange, unmount } = renderFields();
    unmount();
    expect(onChange).not.toHaveBeenCalled();
  });
});
