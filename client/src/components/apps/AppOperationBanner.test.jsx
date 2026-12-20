import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import AppOperationBanner from './AppOperationBanner';

describe('AppOperationBanner deploy states', () => {
  it('shows running, completed, failed and cancelled headings', () => {
    const { rerender } = render(<AppOperationBanner appName="Demo" type="deploy" steps={[]} />);
    expect(screen.getByText('Deploying Demo…')).toBeTruthy();
    rerender(<AppOperationBanner appName="Demo" type="deploy" steps={[]} completed />);
    expect(screen.getByText('Deployed Demo')).toBeTruthy();
    rerender(<AppOperationBanner appName="Demo" type="deploy" steps={[]} error="exit 1" />);
    expect(screen.getByText('Deploy failed for Demo')).toBeTruthy();
    rerender(<AppOperationBanner appName="Demo" type="deploy" steps={[]} error="Deploy cancelled" cancelled />);
    expect(screen.getByText('Deploy cancelled for Demo')).toBeTruthy();
  });

  it('falls back to the failed label when cancelled has no label for the type', () => {
    render(<AppOperationBanner appName="Demo" type="update" steps={[]} error="x" cancelled />);
    expect(screen.getByText('Update failed for Demo')).toBeTruthy();
  });
});
