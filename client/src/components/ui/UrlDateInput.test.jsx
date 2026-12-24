import { describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { renderAndTypeOnMount } from '../../test/typeOnMount.jsx';
import UrlDateInput from './UrlDateInput';

describe('UrlDateInput', () => {
  it('keeps a date typed as the field appears', () => {
    const onCommit = vi.fn();
    const from = renderAndTypeOnMount(<UrlDateInput aria-label="From date" value="2026-09-01" onCommit={onCommit} />, 'From date', '0002-09-29');
    expect(from).toHaveValue('0002-09-29');
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(from); // left half-typed: the date in use shows again
    expect(from).toHaveValue('2026-09-01');
  });
});
