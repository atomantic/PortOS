import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const slot = vi.hoisted(() => ({ value: null, options: null }));
vi.mock('../../hooks/useSseJobSlot.js', () => ({
  default: (options) => { slot.options = options; return slot.value; },
}));
vi.mock('../../services/apiGithub', () => ({
  startGitHubSignIn: vi.fn(async () => ({ jobId: 'job-1' })),
  gitHubSignInEventsUrl: (jobId) => `/api/github/sign-in/${jobId}/events`,
  cancelGitHubSignIn: vi.fn(),
}));

import { startGitHubSignIn } from '../../services/apiGithub';
import GitHubSignIn from './GitHubSignIn';

describe('GitHubSignIn', () => {
  it('starts gh sign-in for its host instead of opening a terminal', async () => {
    const start = vi.fn();
    slot.value = { active: false, pending: false, latest: null, start, cancel: vi.fn() };
    render(<GitHubSignIn host="ghe.example.com" />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in on ghe.example.com' }));
    expect(start).toHaveBeenCalledTimes(1);
    await slot.options.startRequest();
    expect(startGitHubSignIn).toHaveBeenCalledWith('ghe.example.com', { silent: true });
  });

  it('shows the one-time code and a link to approve it, and reports completion', () => {
    const onSignedIn = vi.fn();
    slot.value = { active: true, pending: false, latest: { type: 'device-code', code: 'ABCD-1234', url: 'https://ghe.example.com/login/device' }, start: vi.fn(), cancel: vi.fn() };
    render(<GitHubSignIn host="ghe.example.com" onSignedIn={onSignedIn} />);
    expect(screen.getByText('ABCD-1234')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open ghe.example.com/ })).toHaveAttribute('href', 'https://ghe.example.com/login/device');
    slot.options.onComplete();
    expect(onSignedIn).toHaveBeenCalledTimes(1);
  });
});
