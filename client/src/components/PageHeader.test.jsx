import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Brain } from './icons';
import PageHeader from './PageHeader';

describe('PageHeader', () => {
  it('renders the title as an h1', () => {
    render(<PageHeader title="Brain" />);
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toBe('Brain');
    expect(h1.getAttribute('class')).toContain('text-port-text');
    expect(h1.getAttribute('class')).not.toContain('text-white');
  });

  it('renders an icon when provided and marks it aria-hidden', () => {
    const { container } = render(<PageHeader icon={Brain} title="Brain" />);
    const svg = container.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders no icon element when icon is omitted', () => {
    const { container } = render(<PageHeader title="Settings" />);
    expect(container.querySelector('svg')).toBeNull();
  });

  it('applies a custom icon color class', () => {
    const { container } = render(<PageHeader icon={Brain} iconColor="text-port-error" title="MeatSpace" />);
    expect(container.querySelector('svg').getAttribute('class')).toContain('text-port-error');
  });

  it('defaults the icon color to the accent token', () => {
    const { container } = render(<PageHeader icon={Brain} title="Brain" />);
    expect(container.querySelector('svg').getAttribute('class')).toContain('text-port-accent');
  });

  it('renders the subtitle when provided', () => {
    render(<PageHeader title="Calendar" subtitle="Unified calendar and event management" />);
    expect(screen.getByText('Unified calendar and event management')).toBeTruthy();
  });

  it('omits the subtitle paragraph when not provided', () => {
    const { container } = render(<PageHeader title="Settings" />);
    expect(container.querySelector('p')).toBeNull();
  });

  it('renders the actions slot', () => {
    render(
      <PageHeader
        title="Brain"
        actions={<span>12 links</span>}
      />
    );
    expect(screen.getByText('12 links')).toBeTruthy();
  });

  // AIProviders/PromptManager moved their page-action rows into this
  // slot (#5653) precisely so the buttons stay on the title row instead of
  // consuming a second band of vertical space above the fold.
  it('keeps the actions inside the bar, on the title row', () => {
    const { container } = render(
      <PageHeader
        title="AI Providers"
        actions={<button type="button">Add Provider</button>}
      />
    );
    const bar = container.firstChild;
    const button = screen.getByRole('button', { name: 'Add Provider' });
    const heading = screen.getByRole('heading', { level: 1 });
    expect(bar.contains(button)).toBe(true);
    // Both sit in the header's single flex row, so the actions never open a
    // second band of vertical space below the title.
    expect(button.closest('div').parentElement).toBe(heading.closest('div').parentElement.parentElement);
  });

  // A wide actions group (e.g. GitHub's five-tab RouteTabsHeader) must be able
  // to shrink to the row width so its own scroller takes over; without min-w-0
  // it keeps min-content width and clips off-screen on phones.
  it('lets the actions group shrink to the header width so its own scroller can take over', () => {
    render(
      <PageHeader
        title="GitHub"
        actions={<div data-testid="wide-actions">tabs</div>}
      />
    );
    const cls = screen.getByTestId('wide-actions').parentElement.getAttribute('class');
    expect(cls).toContain('min-w-0');
    expect(cls).toContain('max-w-full');
    expect(cls).toContain('shrink-0');
  });

  it('gives the non-compact title container flex-auto so wide actions wrap instead of squeezing the heading', () => {
    render(
      <PageHeader
        title="FableLoom"
        subtitle="Branching narratives readers play through as a graph of scenes."
        actions={<button type="button">New loom</button>}
      />
    );
    const heading = screen.getByRole('heading', { level: 1, name: 'FableLoom' });
    const titleRow = heading.closest('div').parentElement;
    const actionsRow = screen.getByRole('button', { name: 'New loom' }).parentElement;
    expect(titleRow.getAttribute('class')).toContain('flex-auto');
    expect(titleRow.getAttribute('class')).not.toContain('flex-1');
    expect(actionsRow.getAttribute('class')).toContain('shrink-0');
  });

  it('keeps the standardized padding + border on the outer container', () => {
    const { container } = render(<PageHeader title="Goals" />);
    const cls = container.firstChild.getAttribute('class');
    expect(cls).toContain('border-b');
    expect(cls).toContain('border-port-border');
    expect(cls).toContain('px-3');
    expect(cls).toContain('sm:px-4');
  });

  it('merges a caller-supplied className onto the container', () => {
    const { container } = render(<PageHeader title="Goals" className="bg-port-card" />);
    expect(container.firstChild.getAttribute('class')).toContain('bg-port-card');
  });

  it('supports compact studio density and an optional leading slot', () => {
    const { container } = render(
      <PageHeader
        compact
        leading={<a href="/film">Back</a>}
        icon={Brain}
        title="Studio"
        subtitle="Draft 1"
        actions={<button type="button">Save</button>}
      />
    );
    expect(container.firstChild.getAttribute('class')).toContain('py-1');
    expect(screen.getByRole('link', { name: 'Back' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Studio' })).toBeTruthy();
    expect(screen.getByText('Draft 1')).toBeTruthy();
  });

  it('lets a caller-supplied vertical padding utility replace the default vertical padding', () => {
    const { container } = render(<PageHeader compact title="Shell" className="-mx-2 py-0" />);
    const cls = container.firstChild.getAttribute('class');
    expect(cls).toContain('py-0');
    expect(cls).not.toContain('py-1');
  });
});
