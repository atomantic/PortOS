import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../lib/router/index.js', () => ({
  useSearchParams: () => [new URLSearchParams()],
}));

vi.mock('../services/apiAuth.js', () => ({
  getAuthStatus: vi.fn(),
  loginWithPassword: vi.fn(),
}));

import Login, { sanitizeNext } from './Login';
import { getAuthStatus, loginWithPassword } from '../services/apiAuth.js';

// Open-redirect regression: an attacker who can craft a /login URL must not
// be able to bounce the signed-in user off-origin or execute script.
describe('Login sanitizeNext', () => {
  it('accepts a same-origin app path', () => {
    expect(sanitizeNext('/')).toBe('/');
    expect(sanitizeNext('/brain/inbox')).toBe('/brain/inbox');
    expect(sanitizeNext('/settings/security?tab=password')).toBe('/settings/security?tab=password');
  });

  it('rejects absolute URLs', () => {
    expect(sanitizeNext('https://attacker.example')).toBe('/');
    expect(sanitizeNext('http://attacker.example')).toBe('/');
  });

  it('rejects protocol-relative URLs', () => {
    expect(sanitizeNext('//attacker.example')).toBe('/');
    expect(sanitizeNext('//evil.com/path')).toBe('/');
  });

  it('rejects non-http schemes', () => {
    expect(sanitizeNext('javascript:alert(1)')).toBe('/');
    expect(sanitizeNext('data:text/html,<script>...</script>')).toBe('/');
    expect(sanitizeNext('file:///etc/passwd')).toBe('/');
  });

  it('rejects empty / non-string inputs', () => {
    expect(sanitizeNext(null)).toBe('/');
    expect(sanitizeNext(undefined)).toBe('/');
    expect(sanitizeNext('')).toBe('/');
    expect(sanitizeNext(123)).toBe('/');
  });

  it('rejects backslash-prefixed paths some browsers normalize to //', () => {
    expect(sanitizeNext('/\\attacker.example')).toBe('/');
  });
});

describe('Login error accessibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAuthStatus.mockResolvedValue({ enabled: true });
  });

  it('binds #login-password to the error alert with aria-invalid and aria-describedby on failed sign-in', async () => {
    const badPassword = Object.assign(new Error('Unauthorized'), { code: 'AUTH_BAD_PASSWORD' });
    loginWithPassword.mockRejectedValue(badPassword);

    const user = userEvent.setup();
    render(<Login />);

    const passwordInput = await screen.findByLabelText('Password');
    expect(passwordInput.id).toBe('login-password');
    expect(passwordInput).not.toHaveAttribute('aria-invalid');
    expect(passwordInput).not.toHaveAttribute('aria-describedby');

    await user.type(passwordInput, 'wrong-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Incorrect password');
    expect(alert.id).toBeTruthy();
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true');
    expect(passwordInput).toHaveAttribute('aria-describedby', alert.id);
  });
});
