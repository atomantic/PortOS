import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getRequiredCiMigration, applyRequiredCiMigration } from '../../services/apiReview.js';
import RequiredCiMigrationApproval from './RequiredCiMigrationApproval.jsx';

vi.mock('../../services/apiReview.js', () => ({
  getRequiredCiMigration: vi.fn(),
  applyRequiredCiMigration: vi.fn(),
}));

describe('Required CI change approval', () => {
  it('shows the exact change and requires review and password before applying', async () => {
    const revision = 'a'.repeat(64);
    getRequiredCiMigration.mockResolvedValue({
      repository: 'example/project', base: 'main', rulesetName: 'Main', rulesetId: 4,
      pullNumber: 7, head: 'b'.repeat(40), add: ['Backend', 'Admin'], remove: 'Legacy check',
      diffUrl: 'https://github.com/example/project/compare/example', runId: 80, revision, applyEnabled: true,
    });
    applyRequiredCiMigration.mockResolvedValue({ applied: true });
    const onApplied = vi.fn();
    render(<RequiredCiMigrationApproval notificationId="review-1" onApplied={onApplied} />);
    const apply = await screen.findByRole('button', { name: 'Apply required check change' });
    expect(screen.getByText('Legacy check')).toBeInTheDocument();
    expect(screen.getByText('Backend')).toBeInTheDocument();
    expect(apply).toBeDisabled();
    const passwordInput = screen.getByLabelText('Confirm your PortOS instance password');
    expect(passwordInput.id).toMatch(/-password$/);
    fireEvent.change(passwordInput, { target: { value: 'confirmation-only' } });
    expect(apply).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(apply).not.toBeDisabled();
    fireEvent.click(apply);
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(applyRequiredCiMigration).toHaveBeenCalledWith('review-1', revision, 'confirmation-only');
    expect(screen.getByRole('status')).toHaveTextContent('has not been merged');
  });

  it('binds submission errors to the password input with aria-invalid and aria-describedby', async () => {
    const revision = 'a'.repeat(64);
    getRequiredCiMigration.mockResolvedValue({
      repository: 'example/project', base: 'main', rulesetName: 'Main', rulesetId: 4,
      pullNumber: 7, head: 'b'.repeat(40), add: ['Backend'], remove: 'Legacy check',
      diffUrl: 'https://github.com/example/project/compare/example', runId: 80, revision, applyEnabled: true,
    });
    applyRequiredCiMigration.mockRejectedValueOnce(new Error('Incorrect password'));
    render(<RequiredCiMigrationApproval notificationId="review-2" onApplied={vi.fn()} />);
    const apply = await screen.findByRole('button', { name: 'Apply required check change' });
    const passwordInput = screen.getByLabelText('Confirm your PortOS instance password');
    fireEvent.change(passwordInput, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(apply);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Incorrect password');
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
    expect(passwordInput).toHaveAttribute('aria-describedby', alert.id);
  });
});
