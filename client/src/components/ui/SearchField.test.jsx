import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SearchField from './SearchField';

describe('SearchField', () => {
  it('exposes a labelled search input with the given value', () => {
    render(<SearchField label="Search decks" value="tar" onChange={() => {}} />);
    const input = screen.getByRole('searchbox', { name: 'Search decks' });
    expect(input.value).toBe('tar');
  });

  it('reports each edit through onChange', () => {
    const onChange = vi.fn();
    render(<SearchField label="Search decks" value="" onChange={onChange} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search decks' }), { target: { value: 'ace' } });
    expect(onChange).toHaveBeenCalledWith('ace');
  });

  it('shows a clear button only while there is a query, and clearing empties it', () => {
    const onChange = vi.fn();
    const { rerender } = render(<SearchField label="Search decks" value="" onChange={onChange} />);
    expect(screen.queryByRole('button', { name: 'Clear Search decks' })).toBeNull();
    rerender(<SearchField label="Search decks" value="ace" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Search decks' }));
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('restores focus to the search input when clearing', () => {
    function StatefulSearch() {
      const [value, setValue] = useState('ace');
      return <SearchField label="Search decks" value={value} onChange={setValue} />;
    }

    render(<StatefulSearch />);
    const input = screen.getByRole('searchbox', { name: 'Search decks' });
    const clearButton = screen.getByRole('button', { name: 'Clear Search decks' });

    clearButton.focus();
    expect(document.activeElement).toBe(clearButton);

    fireEvent.click(clearButton);
    expect(screen.queryByRole('button', { name: 'Clear Search decks' })).toBeNull();
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
  });

  it('uses themed text color and inherits the single global focus-visible ring', () => {
    render(<SearchField label="Search decks" value="" onChange={() => {}} />);
    const input = screen.getByRole('searchbox', { name: 'Search decks' });
    expect(input.className).toContain('text-port-text');
    expect(input.className).not.toContain('text-white');
    expect(input.className).not.toContain('focus:outline-hidden');
    expect(input.className).not.toContain(`focus:${['outline', 'none'].join('-')}`);
    expect(input.className).not.toContain('focus-visible:ring-2');
  });

  it('announces how many rows match a query, and nothing without one or while they load', () => {
    const field = (value, results) => <SearchField label="Search decks" value={value} onChange={() => {}} results={results} />;
    const { rerender } = render(field('', 12));
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    rerender(field('tar', null));
    expect(status).toBeEmptyDOMElement();
    rerender(field('tar', 1));
    expect(status).toHaveTextContent('1 result');
    rerender(field('tarx', 0));
    expect(status).toHaveTextContent('No results');
  });
});
