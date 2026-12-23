import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SheetField } from './SheetFields';

describe('SheetField measured size', () => {
  it('writes meters per dimension and clears a blank one, then the whole field', () => {
    const onChange = vi.fn();
    const { rerender } = render(<SheetField fieldKey="dimensions" label="Measured size (meters)" kind="dimensions" value={{ heightM: 2 }} onChange={onChange} />);
    expect(screen.getByLabelText('Height').value).toBe('2');
    fireEvent.change(screen.getByLabelText('Width'), { target: { value: '1.25' } });
    expect(onChange).toHaveBeenLastCalledWith('dimensions', { heightM: 2, widthM: 1.25 });
    fireEvent.change(screen.getByLabelText('Height'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith('dimensions', null);
    rerender(<SheetField fieldKey="dimensions" label="Measured size (meters)" kind="dimensions" value="" onChange={onChange} />);
    expect(screen.getByLabelText('Depth').value).toBe('');
  });
});
