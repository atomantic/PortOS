import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import ThreadNextStepLine from './ThreadNextStepLine';

const thread = { id: 'th-1', title: 'Cut the reveal', status: 'open', dueAt: '2000-01-02T00:00:00.000Z', nextAction: 'Re-time the reveal' };

describe('ThreadNextStepLine', () => {
  it('links the next step and flags an overdue due date', () => {
    render(<MemoryRouter><ThreadNextStepLine thread={thread} /></MemoryRouter>);
    const link = screen.getByRole('link', { name: /Re-time the reveal/ });
    expect(link.getAttribute('href')).toBe('/brain/threads?thread=th-1');
    expect(screen.getByText(/overdue/)).toBeTruthy();
  });

  it('renders plain text without a link when the row name is already one', () => {
    render(<MemoryRouter><ThreadNextStepLine thread={{ ...thread, dueAt: null }} link={false} /></MemoryRouter>);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Re-time the reveal')).toBeTruthy();
  });
});
