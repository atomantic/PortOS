import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import PostMoreOptionsLink from './PostMoreOptionsLink.jsx';
import ActionQueueRow from '../../review/ActionQueueRow.jsx';

vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: vi.fn() }));

describe('PostMoreOptionsLink', () => {
  it('forwards validated same-origin returnTo without start=one', () => {
    render(
      <MemoryRouter>
        <PostMoreOptionsLink from="dashboard" returnTo="/review?view=today" />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'More options' }))
      .toHaveAttribute('href', '/post/launcher?from=dashboard&returnTo=%2Freview%3Fview%3Dtoday');
  });

  it('drops off-origin returnTo values', () => {
    render(
      <MemoryRouter>
        <PostMoreOptionsLink from="review" returnTo="https://evil.example/phish" />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'More options' }))
      .toHaveAttribute('href', '/post/launcher?from=review');
  });

  it('threads the current review path from ActionQueueRow for product:daily-post', () => {
    const item = {
      id: 'product:daily-post',
      source: 'product',
      sourceLabel: 'Daily POST',
      title: 'Daily POST',
      summary: 'Practice today',
      drillTo: '/post/launcher?start=one&from=review',
      drillLabel: 'One drill, about a minute',
    };

    render(
      <MemoryRouter>
        <ActionQueueRow item={item} returnTo="/review?view=today" onSelect={vi.fn()} onDrill={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'More options' }))
      .toHaveAttribute('href', '/post/launcher?from=review&returnTo=%2Freview%3Fview%3Dtoday');
  });
});
