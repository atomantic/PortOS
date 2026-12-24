import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import CompletenessResults from './CompletenessResults';

const finding = (category, problem) => ({ category, problem, severity: 'medium' });

describe('CompletenessResults', () => {
  it('lists a comic page finding under its own heading, before the unknown ones', () => {
    render(<CompletenessResults
      issues={[finding('new-category', 'Unsorted'), finding('comic-structure', 'Page 3 has no panels')]}
      onDismiss={vi.fn()}
    />);
    const headings = screen.getAllByText(/\(1\)$/).map((heading) => heading.textContent);
    expect(headings).toEqual(['Comic page structure (1)', 'Other (1)']);
  });
});
