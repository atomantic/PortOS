import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RefreshCw } from '../icons';

import InlineStatus from './InlineStatus';

describe('InlineStatus', () => {
  it('renders a role="status" container with an aria-hidden spinning Loader2 icon and text', () => {
    const { container } = render(<InlineStatus>Loading…</InlineStatus>);
    const status = screen.getByRole('status');
    expect(status.tagName).toBe('SPAN');
    expect(status.textContent).toBe('Loading…');
    expect(status.getAttribute('aria-live')).toBeNull();

    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('class')).toContain('animate-spin');
  });

  it('supports polymorphic container tags via the as prop', () => {
    render(<InlineStatus as="div">Reading runtime…</InlineStatus>);
    expect(screen.getByRole('status').tagName).toBe('DIV');
  });

  it('renders sr-only label text when used without visible children', () => {
    const { container } = render(<InlineStatus label="Saving changes…" />);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('Saving changes…');
    const srOnly = container.querySelector('.sr-only');
    expect(srOnly).not.toBeNull();
    expect(srOnly.textContent).toBe('Saving changes…');
  });

  it('omits the icon when icon={null} for text-only status transitions', () => {
    const { container } = render(<InlineStatus as="div" icon={null}>Transitioning task…</InlineStatus>);
    expect(screen.getByRole('status').textContent).toBe('Transitioning task…');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('supports custom icons and disabling spin', () => {
    const { container } = render(
      <InlineStatus icon={RefreshCw} spin={false} iconClassName="text-port-accent">
        Syncing
      </InlineStatus>,
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('class')).not.toContain('animate-spin');
    expect(svg.getAttribute('class')).toContain('text-port-accent');
  });

  it('lets caller display and gap utilities replace the default inline-flex and gap-2', () => {
    render(<InlineStatus as="div" className="flex gap-1.5 text-xs">Working…</InlineStatus>);
    const classes = screen.getByRole('status').className.split(/\s+/);
    expect(classes).toContain('flex');
    expect(classes).not.toContain('inline-flex');
    expect(classes).toContain('gap-1.5');
    expect(classes).not.toContain('gap-2');
  });

  it('lets a call site override role via passthrough props', () => {
    render(<InlineStatus role="alert">Retrying…</InlineStatus>);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Retrying…');
  });
});
