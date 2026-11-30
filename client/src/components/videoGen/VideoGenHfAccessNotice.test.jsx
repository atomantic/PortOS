import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import VideoGenHfAccessNotice from './VideoGenHfAccessNotice';

vi.mock('../ui/Toast');

describe('VideoGenHfAccessNotice', () => {
  it('shows the server message, the license link and the token field for a missing token', () => {
    render(
      <VideoGenHfAccessNotice
        error={{ kind: 'hf_token_missing', repo: 'Org/Gated-Model', message: 'Org/Gated-Model needs a Hugging Face token.' }}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('needs a Hugging Face token');
    expect(screen.getByRole('link', { name: /Org\/Gated-Model/ })).toHaveAttribute('href', 'https://huggingface.co/Org/Gated-Model');
    expect(screen.getByLabelText('Hugging Face read token')).toBeTruthy();
  });

  it('shows the license link when the token has no access (gated_repo)', () => {
    render(<VideoGenHfAccessNotice error={{ kind: 'gated_repo', repo: 'Org/Gated-Model', message: 'Denied.' }} />);
    expect(screen.getByRole('link', { name: /Org\/Gated-Model/ })).toHaveAttribute('href', 'https://huggingface.co/Org/Gated-Model');
  });

  it('renders nothing for an error that is not an access problem', () => {
    const { container } = render(<VideoGenHfAccessNotice error={{ kind: 'download_failed', repo: 'Org/Open', message: 'Network reset.' }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
