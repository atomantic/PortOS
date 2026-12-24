import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ImageVerificationDetails from './ImageVerificationDetails';
import * as api from '../../services/apiMedia';

vi.mock('../../services/apiMedia', () => ({
  verifyImageNow: vi.fn(),
  overrideVerification: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: async () => ({ providers: [
    { id: 'moonshot', name: 'Moonshot', type: 'api', imageReview: true, models: ['kimi-k2.5'] },
  ] }),
}));
vi.mock('../../services/apiLocalLlm', () => ({ getVisionModels: async () => ({ models: [] }) }));

describe('ImageVerificationDetails', () => {
  it('renders unverified state and triggers verification', async () => {
    const item = { filename: 'test-image.png', prompt: 'a beautiful bird' };
    const onVerificationChange = vi.fn();
    api.verifyImageNow.mockResolvedValueOnce({
      verdict: 'pass',
      summary: 'Clean anatomy, 5 digits detected',
      defects: [],
      hands: [{ location: 'Left hand', visibleDigits: 5, status: 'pass' }],
    });

    render(
      <ImageVerificationDetails
        item={item}
        onVerificationChange={onVerificationChange}
      />
    );

    expect(screen.getByText('Quality & Anatomy Verification')).toBeTruthy();
    const verifyBtn = screen.getByRole('button', { name: /Verify Image/i });
    expect(verifyBtn).toBeTruthy();

    fireEvent.click(verifyBtn);
    await waitFor(() => {
      expect(api.verifyImageNow).toHaveBeenCalledWith({
        filename: 'test-image.png',
        profileId: 'strict_anatomy',
      }, { silent: true });
      expect(onVerificationChange).toHaveBeenCalled();
    });
  });

  it('renders verified state with defects and supports operator override', async () => {
    const item = {
      filename: 'defective.png',
      prompt: 'person with hands',
      verification: {
        verdict: 'fail',
        summary: 'Extra fingers detected on left hand',
        reviewer: { providerId: 'local-reviewer', model: 'qwen3.8:27b' },
        defects: [
          { dimension: 'hands_and_fingers', claim: '6 fingers visible', region: 'Left hand' },
        ],
        hands: [{ location: 'Left hand', visibleDigits: 6, status: 'fail' }],
      },
    };
    const onVerificationChange = vi.fn();
    api.overrideVerification.mockResolvedValueOnce({
      ...item.verification,
      verdict: 'pass',
      overridden: true,
    });

    render(
      <ImageVerificationDetails
        item={item}
        onVerificationChange={onVerificationChange}
      />
    );

    expect(screen.getByText('Defect Flagged')).toBeTruthy();
    expect(screen.getByText('qwen3.8:27b')).toBeTruthy();
    expect(screen.getByText(/Extra fingers detected on left hand/i)).toBeTruthy();
    expect(screen.getByText(/6 fingers visible/i)).toBeTruthy();
    expect(screen.getByText(/6 digits · ⚠/i)).toBeTruthy();

    const overrideBtn = screen.getByRole('button', { name: /Force Pass \(False Alarm\)/i });
    expect(overrideBtn).toBeTruthy();

    fireEvent.click(overrideBtn);
    await waitFor(() => {
      expect(api.overrideVerification).toHaveBeenCalledWith({
        filename: 'defective.png',
        verdict: 'pass',
        notes: 'Operator verified clean / false positive override',
      }, { silent: true });
      expect(onVerificationChange).toHaveBeenCalled();
    });
  });

  it('gives every control a full touch target, before and after a check', async () => {
    const { rerender } = render(<ImageVerificationDetails item={{ filename: 'plain.png' }} />);
    // A studio button has the size of its own.
    const controls = () => [...screen.getAllByRole('button'), ...screen.getAllByRole('combobox')].filter(control => !control.matches('.port-studio-btn'));
    for (const control of controls()) expect(control).toHaveClass('pointer-coarse:min-h-11');
    rerender(<ImageVerificationDetails item={{ filename: 'defective.png', verification: { verdict: 'fail', summary: 'Extra finger' } }} />);
    expect(screen.getByRole('button', { name: /Force Pass/ })).toBeInTheDocument();
    for (const control of controls()) expect(control).toHaveClass('pointer-coarse:min-h-11');
  });

  it('submits the configured provider and model to the API', async () => {
    const item = { filename: 'test-kimi.png', prompt: 'a cybernetic hand' };
    const onVerificationChange = vi.fn();
    api.verifyImageNow.mockResolvedValueOnce({
      verdict: 'pass',
      summary: 'Clean anatomy, 5 digits detected',
      defects: [],
      hands: [{ location: 'Hand', visibleDigits: 5, status: 'pass' }],
    });

    render(
      <ImageVerificationDetails
        item={item}
        onVerificationChange={onVerificationChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Choose reviewer' }));
    await screen.findByRole('option', { name: 'Moonshot' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Vision reviewer provider' }), { target: { value: 'moonshot' } });
    const modelSelect = screen.getByRole('combobox', { name: 'Vision reviewer model' });
    expect(modelSelect).toBeTruthy();
    fireEvent.change(modelSelect, { target: { value: 'kimi-k2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer: kimi-k2.5', expanded: true }));

    const verifyBtn = screen.getByRole('button', { name: /Verify Image/i });
    fireEvent.click(verifyBtn);

    await waitFor(() => {
      expect(api.verifyImageNow).toHaveBeenCalledWith({
        filename: 'test-kimi.png',
        profileId: 'strict_anatomy',
        reviewer: { providerId: 'moonshot', model: 'kimi-k2.5' },
      }, { silent: true });
    });
  });
});
