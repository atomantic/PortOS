import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import PublishCard from './PublishCard.jsx';
import { findFoldedAnchorHost, openAnchorHost } from '../../../lib/unfoldToAnchor.js';

const card = (props = {}) => (
  <PublishCard projectId="mv-1" cardId="assets" label="Release assets" summary="Built" {...props}>
    <p>Card body</p>
  </PublishCard>
);

describe('PublishCard', () => {
  beforeEach(() => localStorage.clear());

  it('opens by default and folds to its header with the summary beside it', () => {
    render(card());
    const toggle = screen.getByRole('button', { name: /Release assets/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Card body')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Card body')).not.toBeVisible(); // folded, still mounted for deep links
    expect(screen.getByText('Built')).toBeInTheDocument();
  });

  it('starts folded when it needs nothing, and remembers a toggle per project', () => {
    const { unmount } = render(card({ defaultOpen: false }));
    expect(screen.getByText('Card body')).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Release assets/ }));
    unmount();
    const { unmount: unmountAgain } = render(card({ defaultOpen: false }));
    expect(screen.getByText('Card body')).toBeVisible();
    unmountAgain();
    // another project keeps its own default
    render(card({ projectId: 'mv-2', defaultOpen: false }));
    expect(screen.getByText('Card body')).not.toBeVisible();
  });

  it('keeps header actions outside the fold toggle', () => {
    render(card({ actions: <button type="button">Rebuild kit</button> }));
    fireEvent.click(screen.getByRole('button', { name: /Release assets/ }));
    expect(screen.getByRole('button', { name: 'Rebuild kit' })).toBeInTheDocument();
  });

  it('renders a lazy card body on first open, keeps it mounted after, and still exposes its own body id while folded', () => {
    render(card({ defaultOpen: false, lazy: true }));
    const toggle = screen.getByRole('button', { name: /Release assets/ });
    expect(screen.queryByText('Card body')).toBeNull();
    expect(document.getElementById('mv-publish-card-assets')).not.toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('Card body')).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.getByText('Card body')).not.toBeVisible();
  });

  it('renders a lazy card that was remembered open straight away', () => {
    const { unmount } = render(card({ defaultOpen: false, lazy: true }));
    fireEvent.click(screen.getByRole('button', { name: /Release assets/ }));
    unmount();
    render(card({ defaultOpen: false, lazy: true }));
    expect(screen.getByText('Card body')).toBeVisible();
  });

  it('opens a folded lazy card for an anchor that only exists inside its body', () => {
    render(card({ defaultOpen: false, lazy: true, anchors: ['mv-example-anchor'] }));
    const host = findFoldedAnchorHost('mv-example-anchor');
    expect(host).not.toBeNull();
    expect(document.getElementById('mv-example-anchor')).toBeNull();
    act(() => openAnchorHost(host));
    expect(screen.getByText('Card body')).toBeVisible();
    act(() => openAnchorHost(host)); // already open: does not fold it again
    expect(screen.getByText('Card body')).toBeVisible();
  });
});
