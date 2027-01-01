import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';

vi.mock('../../services/apiPrompts', () => ({
  getPrompt: vi.fn(),
  savePrompt: vi.fn(),
}));

vi.mock('../../services/apiProviders', () => ({
  getProviders: vi.fn(),
}));

vi.mock('../ui/Toast');

import StagePromptModelPicker from './StagePromptModelPicker';
import { getPrompt, savePrompt } from '../../services/apiPrompts';
import { getProviders } from '../../services/apiProviders';

describe('StagePromptModelPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a retryable error when the prompt read fails', async () => {
    getPrompt.mockRejectedValueOnce(new Error('prompt 503'));
    getProviders.mockResolvedValue({ providers: [] });
    render(<StagePromptModelPicker stageName="adapt" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('prompt 503');
    expect(screen.queryByText(/not found/)).not.toBeInTheDocument();
  });

  it('a11y: Tier and Specific mode toggle buttons meet the 44px touch-target floor', async () => {
    getPrompt.mockResolvedValue({ provider: null, model: 'default', timeout: null });
    getProviders.mockResolvedValue({
      activeProvider: 'openai',
      providers: [
        { id: 'openai', enabled: true, defaultModel: 'gpt-4o', models: ['gpt-4o'] },
      ],
    });

    render(<StagePromptModelPicker stageName="adapt" label="Adapt Stage" />);

    const tierBtn = await screen.findByRole('button', { name: 'Tier' });
    const specificBtn = await screen.findByRole('button', { name: 'Specific' });

    expect(tierBtn.className).toContain('min-h-[44px]');
    expect(tierBtn.className).toContain('min-w-[44px]');
    expect(tierBtn.className).toContain('flex');
    expect(tierBtn.className).toContain('items-center');
    expect(tierBtn.className).toContain('justify-center');

    expect(specificBtn.className).toContain('min-h-[44px]');
    expect(specificBtn.className).toContain('min-w-[44px]');
    expect(specificBtn.className).toContain('flex');
    expect(specificBtn.className).toContain('items-center');
    expect(specificBtn.className).toContain('justify-center');
  });

  it('keeps a typed timeout after a failed save, and sends it again on the next blur', async () => {
    getPrompt.mockResolvedValue({ provider: null, model: 'default', timeout: null });
    getProviders.mockResolvedValue({ activeProvider: null, providers: [] });
    savePrompt.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    render(<StagePromptModelPicker stageName="adapt" />);
    const timeout = await screen.findByLabelText(/Timeout override/);
    const typedMs = 90000;
    fireEvent.change(timeout, { target: { value: String(typedMs) } });
    await act(async () => fireEvent.blur(timeout));
    expect(timeout).toHaveValue(typedMs);
    await act(async () => fireEvent.blur(timeout));
    expect(savePrompt.mock.calls.map(([, body]) => body)).toEqual([{ timeout: typedMs }, { timeout: typedMs }]);
    expect(timeout).toHaveValue(typedMs);
  });
});
