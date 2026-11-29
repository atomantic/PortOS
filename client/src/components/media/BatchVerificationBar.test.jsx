import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import BatchVerificationBar from './BatchVerificationBar';

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: async () => ({ providers: [
    { id: 'local', name: 'Local LM Studio', type: 'api', endpoint: 'http://127.0.0.1:1234/v1/chat/completions', imageReview: true, models: ['custom-vlm', 'text-only'] },
    { id: 'non-reviewer', name: 'Non-reviewer', imageReview: false, models: ['unavailable-model'] },
  ] }),
}));
vi.mock('../../services/apiLocalLlm', () => ({
  getVisionModels: async () => ({ models: [{ id: 'custom-vlm', providerId: 'local', backend: 'lmstudio' }] }),
}));

describe('BatchVerificationBar', () => {
  it('renders correctly with selection count and triggers actions', async () => {
    const onSelectAll = vi.fn();
    const onClearSelection = vi.fn();
    const onRunBatchVerify = vi.fn();
    const onCancel = vi.fn();
    const onProfileChange = vi.fn();

    render(
      <BatchVerificationBar
        selectedCount={3}
        totalImages={5}
        onSelectAll={onSelectAll}
        onClearSelection={onClearSelection}
        onRunBatchVerify={onRunBatchVerify}
        onCancel={onCancel}
        selectedProfile="strict_anatomy"
        onProfileChange={onProfileChange}
      />
    );

    await screen.findByRole('option', { name: 'Local LM Studio' });
    expect(screen.getByText('Batch Verify: 3 selected')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Select All \(5\)/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Clear/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Verify Selected \(3\)/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Select All \(5\)/i }));
    expect(onSelectAll).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Clear/i }));
    expect(onClearSelection).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Verify Selected \(3\)/i }));
    expect(onRunBatchVerify).toHaveBeenCalledWith('strict_anatomy', undefined);

    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('offers reported local vision models and passes the chosen pair to the batch', async () => {
    const onRunBatchVerify = vi.fn();
    render(<BatchVerificationBar selectedCount={1} onRunBatchVerify={onRunBatchVerify} />);
    await screen.findByRole('option', { name: 'Local LM Studio' });
    expect(screen.queryByRole('option', { name: 'Non-reviewer' })).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: 'Vision reviewer provider' }), { target: { value: 'local' } });
    const modelSelect = await screen.findByRole('combobox', { name: 'Vision reviewer model' });
    expect(screen.getByRole('option', { name: 'custom-vlm' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'text-only' })).toBeNull();
    const verify = screen.getByRole('button', { name: 'Verify Selected (1)' });
    expect(verify).toBeDisabled();
    fireEvent.change(modelSelect, { target: { value: 'custom-vlm' } });
    fireEvent.click(verify);

    expect(onRunBatchVerify).toHaveBeenCalledExactlyOnceWith('strict_anatomy', { providerId: 'local', model: 'custom-vlm' });
  });

  it('displays progress when isVerifying is true', async () => {
    render(
      <BatchVerificationBar
        selectedCount={2}
        totalImages={2}
        isVerifying={true}
        progress={{ current: 1, total: 2 }}
      />
    );

    await screen.findByRole('option', { name: 'Local LM Studio' });
    expect(screen.getByText(/Verifying 1 of 2\.\.\./i)).toBeTruthy();
  });
});
