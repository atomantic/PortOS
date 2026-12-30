import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ProviderEnvironmentTab from './ProviderEnvironmentTab';

const renderTab = (envVars, secretEnvVars) => {
  const formData = { type: 'cli', envVars, secretEnvVars };
  const setFormData = vi.fn();
  render(
    <ProviderEnvironmentTab
      formData={formData}
      setFormData={setFormData}
      managedContext={null}
      newEnvKey=""
      setNewEnvKey={() => {}}
      newEnvValue=""
      setNewEnvValue={() => {}}
      newEnvSecret={false}
      setNewEnvSecret={() => {}}
    />
  );
  return { setFormData };
};

describe('ProviderEnvironmentTab row controls', () => {
  it('exposes the secret toggle as a named, pressed button with the emoji hidden', () => {
    renderTab({ API_TOKEN: 'abc' }, ['API_TOKEN']);

    const toggle = screen.getByRole('button', { name: 'Mark API_TOKEN as secret' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('🔒')).toHaveAttribute('aria-hidden', 'true');
  });

  it('reports an unmasked variable as not pressed and unmasks it on click', () => {
    const { setFormData } = renderTab({ REGION: 'us-east' }, []);

    const toggle = screen.getByRole('button', { name: 'Mark REGION as secret' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('🔓')).toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(toggle);
    const next = setFormData.mock.calls[0][0]({ type: 'cli', envVars: { REGION: 'us-east' }, secretEnvVars: [] });
    expect(next.secretEnvVars).toEqual(['REGION']);
  });

  it('names the variable on its remove button', () => {
    const { setFormData } = renderTab({ API_TOKEN: 'abc', REGION: 'us-east' }, []);

    fireEvent.click(screen.getByRole('button', { name: 'Remove REGION' }));

    const next = setFormData.mock.calls[0][0]({ type: 'cli', envVars: { API_TOKEN: 'abc', REGION: 'us-east' }, secretEnvVars: [] });
    expect(next.envVars).toEqual({ API_TOKEN: 'abc' });
  });
});
