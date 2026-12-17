import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import LlamaServerCard from './LlamaServerCard.jsx';
import {
  cancelSpecDecodeModelDownload, downloadSpecDecodeModel, removeSpecDecodeModel,
} from '../../services/apiLocalLlm.js';

vi.mock('../../services/apiLocalLlm.js', () => ({
  cancelSpecDecodeModelDownload: vi.fn(),
  downloadSpecDecodeModel: vi.fn(),
  previewLocalLlmDownload: vi.fn(),
  removeSpecDecodeModel: vi.fn(),
}));
vi.mock('../../hooks/useSocketEvent', () => ({ subscribeSocketEvent: () => () => {} }));
vi.mock('../ui/Toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

const status = (model = {}) => ({
  installed: true,
  running: false,
  presets: [{
    id: 'qwen3.8-27b-dspark',
    label: 'Example preset',
    specType: 'none',
    model: {
      role: 'model',
      path: 'models/example.gguf',
      exists: true,
      downloadable: true,
      downloading: false,
      repo: 'example-org/example',
      repoUrl: 'https://example.com/example',
      ...model,
    },
  }],
});

const renderCard = (props) => {
  const element = (next) => (
    <MemoryRouter>
      <LlamaServerCard onDownloadActivityChange={vi.fn()} requestWeightDownload={({ run }) => run()} {...next} />
    </MemoryRouter>
  );
  const view = render(element(props));
  return { rerender: (next) => view.rerender(element(next)) };
};

const start = () => screen.getByRole('button', { name: /Start Speculative Server/ });

describe('LlamaServerCard weight actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps progress after a dropped request until status stops reporting the transfer', async () => {
    const running = status({ exists: false, downloading: true });
    const onRefresh = vi.fn(async () => running);
    downloadSpecDecodeModel.mockRejectedValue(new Error('Failed to fetch'));
    const view = renderCard({ status: status({ exists: false }), onRefresh });

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Download$/ })));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    // The row renders from the retained counter alone: this status says idle.
    view.rerender({ status: running, onRefresh });
    expect(screen.getByRole('progressbar')).toBeInTheDocument();

    view.rerender({ status: status({ exists: false }), onRefresh });
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('stays busy and blocks Start and Delete until the delete and refresh settle, then restores focus', async () => {
    const removal = Promise.withResolvers();
    const refresh = Promise.withResolvers();
    removeSpecDecodeModel.mockReturnValue(removal.promise);
    const onRefresh = vi.fn(() => refresh.promise);
    const view = renderCard({ status: status(), onRefresh });

    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }));
    fireEvent.click(screen.getByRole('button', { name: /Delete weights/ }));

    const busy = screen.getByText(/Deleting/).closest('[tabindex]');
    expect(busy).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Delete$/ })).not.toBeInTheDocument();
    expect(start()).toBeDisabled();

    await act(async () => removal.resolve({ path: 'models/other.gguf' }));
    expect(start()).toBeDisabled();

    view.rerender({ status: status({ exists: false }), onRefresh });
    await act(async () => refresh.resolve());
    expect(screen.getByRole('button', { name: /^Download$/ })).toHaveFocus();
  });

  it('sends one cancel request while the first is in flight', async () => {
    const cancel = Promise.withResolvers();
    cancelSpecDecodeModelDownload.mockReturnValue(cancel.promise);
    renderCard({ status: status({ exists: false, downloading: true }), onRefresh: vi.fn() });

    const button = screen.getByRole('button', { name: /^Cancel$/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(cancelSpecDecodeModelDownload).toHaveBeenCalledTimes(1);

    await act(async () => cancel.resolve({ cancelled: true }));
    expect(button).toBeEnabled();
  });
});
