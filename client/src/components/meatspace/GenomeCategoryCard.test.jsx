import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import GenomeCategoryCard from './GenomeCategoryCard';

describe('GenomeCategoryCard reference URLs', () => {
  it('links HTTP(S) references and renders other schemes as text', () => {
    const references = ['http://example.test/reference', 'javascript:placeholder', 'data:,placeholder'];
    const marker = { id: 'm1', name: 'Example marker', status: 'typical', references, notes: '' };
    render(<GenomeCategoryCard label="Examples" markers={[marker]} />);
    fireEvent.click(screen.getByRole('button', { name: /Example marker/ }));

    expect(screen.getByRole('link', { name: references[0] })).toHaveAttribute('href', references[0]);
    expect(screen.getByText(references[1]).closest('a')).toBeNull();
    expect(screen.getByText(references[2]).closest('a')).toBeNull();
  });
});
