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
});
