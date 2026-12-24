import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import FormAlert from './FormAlert';

describe('FormAlert', () => {
  it('renders an alert with the given id and children', () => {
    render(<FormAlert id="login-error">Invalid credentials</FormAlert>);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'login-error');
    expect(alert).toHaveTextContent('Invalid credentials');
    expect(alert.tagName).toBe('DIV');
  });

  it('supports rendering as a paragraph with custom className', () => {
    render(<FormAlert id="save-err" as="p" className="text-xs text-port-error">Save failed</FormAlert>);
    const alert = screen.getByRole('alert');
    expect(alert.tagName).toBe('P');
    expect(alert).toHaveClass('text-xs', 'text-port-error');
  });

  it('renders nothing when children is empty or falsy', () => {
    const { container } = render(<FormAlert id="empty-err">{''}</FormAlert>);
    expect(container.firstChild).toBeNull();
  });
});
