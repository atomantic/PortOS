import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import LinkCard from './LinkCard';

const link = { id: 'l1', title: 'Example Docs', linkType: 'documentation' };

describe('LinkCard URL rendering', () => {
  it('links both the URL and the open-in-new-tab action for an HTTP(S) URL', () => {
    const url = 'http://example.test/docs';
    render(<LinkCard link={{ ...link, url }} buckets={[]} />);
    expect(screen.getByRole('link', { name: url })).toHaveAttribute('href', url);
    expect(screen.getByRole('link', { name: 'Open Example Docs in a new tab' })).toHaveAttribute('href', url);
  });

  it.each(['javascript:placeholder', 'data:,placeholder'])('renders %s as text without an open action', (url) => {
    const { container } = render(<LinkCard link={{ ...link, url }} buckets={[]} />);
    expect(screen.getByText(url).closest('a')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
  });
});
