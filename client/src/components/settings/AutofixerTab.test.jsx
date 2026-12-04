import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { AutofixerTab } from './AutofixerTab';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../FeatureProviderPicker', () => ({
  default: ({ value, onChange }) => (
    <button type="button" onClick={() => onChange({ providerId: 'codex', model: 'gpt-x' })}>
      Provider: {value.providerId || 'unset'}
    </button>
  ),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
import toast from '../ui/Toast';
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const render = () => {
  const router = createMemoryRouter([
    { path: '/settings/autofixer', element: <AutofixerTab /> },
    { path: '/elsewhere', element: <div>Elsewhere</div> },
  ], { initialEntries: ['/settings/autofixer'] });
  renderBare(<RouterProvider router={router} />);
  return router;
};
describe('Autofixer promotion settings', () => {
  it('loads saved settings and saves the edited promotion options', async () => {
    getSettings.mockResolvedValue({ autofixer: { autoPromote: true, verifyCommand: 'npm test' } });
    patchSettingsSlice.mockResolvedValue({ autofixer: { autoPromote: false, verifyCommand: '' } });
    render();
    await waitFor(() => expect(screen.getByLabelText('Apply fixes automatically')).toBeChecked());
    expect(screen.getByLabelText('Verify command')).toHaveValue('npm test');
    fireEvent.click(screen.getByLabelText('Apply fixes automatically'));
    fireEvent.change(screen.getByLabelText('Verify command'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save Autofixer settings'));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('autofixer', { autoPromote: false, verifyCommand: '' }, { silent: true }));
    expect(toast.success).toHaveBeenCalledWith('Autofixer promotion settings saved');
  });
  it('keeps controls disabled when settings cannot load', async () => {
    getSettings.mockRejectedValue(new Error('unavailable'));
    render();
    await screen.findByRole('alert');
    expect(screen.getByText('Save Autofixer settings')).toBeDisabled();
    getSettings.mockResolvedValue({ autofixer: { autoPromote: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('Save Autofixer settings')).toBeDisabled());
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(patchSettingsSlice).not.toHaveBeenCalled();
  });
  it('shows loading feedback and only enables save after an edit', async () => {
    let resolveSettings;
    getSettings.mockReturnValue(new Promise(resolve => { resolveSettings = resolve; }));
    render();
    expect(screen.getByText('Loading Autofixer settings')).toBeInTheDocument();
    resolveSettings({ autofixer: {} });
    await waitFor(() => expect(screen.getByText('Save Autofixer settings')).toBeDisabled());
    fireEvent.change(screen.getByLabelText('Verify command'), { target: { value: 'npm test' } });
    expect(screen.getByText('Save Autofixer settings')).toBeEnabled();
  });

  it('saves the provider pick with the rest of the form through the one Save button', async () => {
    getSettings.mockResolvedValue({ autofixer: { autoPromote: false, providerId: 'claude-code', model: 'sonnet' } });
    patchSettingsSlice.mockResolvedValue({});
    render();
    fireEvent.click(await screen.findByText('Provider: claude-code'));
    expect(patchSettingsSlice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save Autofixer settings'));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith(
      'autofixer',
      { providerId: 'codex', model: 'gpt-x' },
      { silent: true },
    ));
  });

  it('does not pin a provider the user never chose', async () => {
    getSettings.mockResolvedValue({ autofixer: {} });
    patchSettingsSlice.mockResolvedValue({});
    render();
    await screen.findByText('Provider: unset');
    fireEvent.change(screen.getByLabelText('Verify command'), { target: { value: 'npm test' } });
    fireEvent.click(screen.getByText('Save Autofixer settings'));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith(
      'autofixer',
      { verifyCommand: 'npm test' },
      { silent: true },
    ));
  });

  it('keeps the form dirty and shows the error when a save fails', async () => {
    getSettings.mockResolvedValue({ autofixer: {} });
    patchSettingsSlice.mockRejectedValue(new Error('disk full'));
    render();
    await screen.findByText('Provider: unset');
    fireEvent.change(screen.getByLabelText('Verify command'), { target: { value: 'npm test' } });
    fireEvent.click(screen.getByText('Save Autofixer settings'));
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    expect(screen.getByText('Save Autofixer settings')).toBeEnabled();
  });

  it('asks before navigating away with unsaved changes', async () => {
    getSettings.mockResolvedValue({ autofixer: {} });
    const router = render();
    await screen.findByText('Provider: unset');
    fireEvent.change(screen.getByLabelText('Verify command'), { target: { value: 'npm test' } });
    await act(async () => { await router.navigate('/elsewhere'); });
    expect(screen.getByText('Discard your unsaved Autofixer settings?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByText('Elsewhere');
  });
});
