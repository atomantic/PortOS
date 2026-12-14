import { describe, it, expect, vi } from 'vitest';
import { getGsdProject } from '../../../services/apiGSD.js';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiGSD.js', () => ({
  getGsdProject: vi.fn().mockResolvedValue({ phases: [] }),
}));

import GsdProjectCard from './GsdProjectCard';

const PROJECT = { appId: 'example-app', appName: 'Example App', hasRoadmap: true, hasConcerns: false };

const renderCard = () => render(
  <MemoryRouter>
    <GsdProjectCard project={PROJECT} onRefresh={() => {}} />
  </MemoryRouter>,
);

// The Dashboard link used to render INSIDE the expand <button>. A <Link> is an
// <a>, and an <a> inside a <button> is invalid HTML that drops the link from the
// tab order — it also had to call stopPropagation to suppress the expand it
// should never have triggered. The two are siblings now.
describe('GsdProjectCard header row (nested-interactive regression)', () => {
  it('does not nest the Dashboard link inside the expand button', () => {
    const { container } = renderCard();
    const nested = [...container.querySelectorAll('button, a')]
      .filter((el) => el.querySelector('button, a'));
    expect(nested).toEqual([]);
  });

  it('keeps the Dashboard link focusable and pointing at the app', () => {
    renderCard();
    const link = screen.getByRole('link', { name: /dashboard/i });
    expect(link).toHaveAttribute('href', '/apps/example-app/gsd');
    link.focus();
    expect(document.activeElement).toBe(link);
  });

  it('still expands when the row itself is clicked', async () => {
    renderCard();
    fireEvent.click(screen.getByText('Example App'));
    expect(await screen.findByText('No phases found')).toBeInTheDocument();
  });

  it('reports whether a concerns section is expanded', async () => {
    getGsdProject.mockResolvedValueOnce({
      phases: [],
      concerns: { sections: [{ title: 'Maintenance', severity: 'MEDIUM', items: [{ id: 'example', summary: 'Review the checklist' }] }] },
    });
    renderCard();
    fireEvent.click(screen.getByText('Example App'));

    const toggle = await screen.findByRole('button', { name: /Maintenance/ });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('counts completed phases and labels every timeline entry', async () => {
    getGsdProject.mockResolvedValueOnce({
      phases: [
        { id: '01-setup', status: 'completed' },
        { id: '02-build', status: 'planned' },
        { id: '03-ship', status: 'unplanned' },
      ],
    });
    renderCard();
    fireEvent.click(screen.getByText('Example App'));
    expect(await screen.findByText('01-setup')).toBeInTheDocument();
    expect(screen.getByText('02-build')).toBeInTheDocument();
    expect(screen.getByText('1/3 phases')).toBeInTheDocument();
  });
});
