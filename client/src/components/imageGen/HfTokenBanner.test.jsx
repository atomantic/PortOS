import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import HfTokenBanner from './HfTokenBanner';

vi.mock('../ui/Toast');
const request = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiCore.js', async (importOriginal) => ({ ...(await importOriginal()), request }));

describe('HfTokenBanner', () => {
  it('uses the same guidance and model list for one gated model', () => {
    render(
      <HfTokenBanner
        modelLabel="MuScriptor"
        licenseUrl="https://huggingface.co/MuScriptor/muscriptor-medium"
      />,
    );

    expect(screen.getByText(/needs a free Hugging Face account/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /MuScriptor/i })).toHaveAttribute(
      'href',
      'https://huggingface.co/MuScriptor/muscriptor-medium',
    );
    expect(screen.queryByText(/MuScriptor is a gated model/i)).toBeNull();
  });

  it('renders every supplied gated-model link through that same list', () => {
    render(
      <HfTokenBanner
        models={[
          { label: 'First model', url: 'https://huggingface.co/first' },
          { label: 'Second model', url: 'https://huggingface.co/second' },
        ]}
      />,
    );

    expect(screen.getByRole('link', { name: /First model/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Second model/i })).toBeTruthy();
  });

  it('saves through the one credential setter', async () => {
    request.mockResolvedValue({ id: 'huggingface', configured: true, source: 'settings' });
    const onSaved = vi.fn();
    render(<HfTokenBanner modelLabel="Example" licenseUrl="https://huggingface.co/example" onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('Hugging Face read token'), { target: { value: 'hf_exampleToken' } });
    fireEvent.click(screen.getByRole('button', { name: /Save token/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('/settings/credentials/huggingface', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ value: 'hf_exampleToken' }),
    }));
  });

  it('applies mobile touch-height classes to compact token controls', () => {
    render(
      <HfTokenBanner
        compact
        models={[
          { label: 'Llama Prompt Guard 2 86M', url: 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M', linkLabel: 'Open model card and submit usage request' },
        ]}
      />,
    );

    const tokenInput = screen.getByLabelText('Hugging Face read token');
    expect(tokenInput).toHaveClass('min-h-11', 'sm:min-h-9', 'pointer-coarse:min-h-11');
    expect(tokenInput.parentElement).not.toHaveClass('py-1.5');

    const tokenLink = screen.getByRole('link', { name: 'create a read token' });
    expect(tokenLink).toHaveClass('inline-flex', 'items-center', 'min-h-11', 'sm:min-h-0', 'pointer-coarse:min-h-11');

    const modelLink = screen.getByRole('link', { name: /Open model card and submit usage request/i });
    expect(modelLink).toHaveClass('inline-flex', 'items-center', 'min-h-11', 'sm:min-h-0', 'pointer-coarse:min-h-11');

    const saveButton = screen.getByRole('button', { name: /Save token/ });
    expect(saveButton).toHaveClass('min-h-11', 'sm:min-h-9', 'pointer-coarse:min-h-11');
  });
});
