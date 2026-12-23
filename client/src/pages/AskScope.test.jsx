import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';

import AskScope from './AskScope.jsx';

function AskScopeHarness({ initialScope }) {
  const [scope, setScope] = useState(initialScope);
  return <AskScope scope={scope} setScope={setScope} disabled={false} />;
}

describe('AskScope custom date range accessibility', () => {
  it('links both date inputs with aria-describedby without setting aria-invalid on pristine empty inputs', () => {
    render(<AskScopeHarness initialScope={{ window: 'custom', startDate: '', endDate: '' }} />);

    const startInput = screen.getByLabelText('Start date');
    const endInput = screen.getByLabelText('End date');
    const message = screen.getByText('Choose a start and end date in order.');

    expect(message.id).toBeTruthy();
    expect(message).not.toHaveAttribute('role', 'alert');
    expect(startInput).toHaveAttribute('aria-describedby', message.id);
    expect(endInput).toHaveAttribute('aria-describedby', message.id);
    expect(startInput).not.toHaveAttribute('aria-invalid');
    expect(endInput).not.toHaveAttribute('aria-invalid');
  });

  it('sets aria-invalid="true", aria-describedby, and role="alert" when start date is after end date, and clears them once corrected', async () => {
    const user = userEvent.setup();
    render(<AskScopeHarness initialScope={{ window: 'custom', startDate: '2026-05-10', endDate: '2026-05-01' }} />);

    const startInput = screen.getByLabelText('Start date');
    const endInput = screen.getByLabelText('End date');
    const alert = screen.getByRole('alert');

    expect(alert).toHaveTextContent('Choose a start and end date in order.');
    expect(alert.id).toBeTruthy();
    expect(startInput).toHaveAttribute('aria-invalid', 'true');
    expect(endInput).toHaveAttribute('aria-invalid', 'true');
    expect(startInput).toHaveAttribute('aria-describedby', alert.id);
    expect(endInput).toHaveAttribute('aria-describedby', alert.id);

    // Correct the end date so the range is valid.
    await user.clear(endInput);
    await user.type(endInput, '2026-05-15');

    expect(screen.queryByRole('alert')).toBeNull();
    expect(startInput).not.toHaveAttribute('aria-invalid');
    expect(endInput).not.toHaveAttribute('aria-invalid');
    expect(startInput).not.toHaveAttribute('aria-describedby');
    expect(endInput).not.toHaveAttribute('aria-describedby');
  });
});
