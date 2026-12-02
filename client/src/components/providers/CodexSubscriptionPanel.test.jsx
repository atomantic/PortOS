import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import CodexSubscriptionPanel from './CodexSubscriptionPanel';
import { formatDateTime } from '../../utils/formatters';

afterEach(cleanup);

it('formats Codex reset times locally and preserves unparseable provider text', () => {
  const resetAt = '2026-12-04T19:45:51.000Z';
  render(<CodexSubscriptionPanel codex={{ account: {
    status: 'ready',
    rateLimits: {
      primary: { usedPercent: 70, resetsAt: resetAt },
      secondary: { usedPercent: 20, resetsAt: 'reset after next session' },
    },
  } }} provider={{}} />);
  expect(screen.getByText(new RegExp(`resets ${formatDateTime(resetAt)}`))).toBeInTheDocument();
  expect(screen.getByText(/resets reset after next session/)).toBeInTheDocument();
  expect(screen.queryByText(new RegExp(resetAt))).not.toBeInTheDocument();
});
