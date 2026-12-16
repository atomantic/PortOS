import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../lib/router/index.js';
import RunwayCreative from './RunwayCreative.jsx';

const api = vi.hoisted(() => vi.fn());
vi.mock('../services/apiCore.js', () => ({ request: api }));
const root = '/video-gen/runway-creative';
const task = { id: 'synthetic-task', kind: 'video' };
const page = () => render(<MemoryRouter><RunwayCreative /></MemoryRouter>);

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '', '/media/runway');
  api.mockReset();
});

describe('Media Gen Runway Creative', () => {
  it('does not start sign-in, fetch models, or generate on an unconnected visit', async () => {
    api.mockResolvedValue({ connected: false });
    page();
    expect(await screen.findByRole('button', { name: 'Connect Runway Creative' })).toBeEnabled();
    expect(api).toHaveBeenCalledExactlyOnceWith(`${root}/status`, { silent: true });
  });

  it('finds the model, sends one generation and saves the result to the standard history link', async () => {
    api.mockImplementation(async (path) => ({
      status: { connected: true },
      models: { models: { image: [], video: [{ id: 'gen-4.5', label: 'Gen-4.5' }] } },
      generate: task, task: { status: 'ready' }, import: { key: 'video:upload-example' },
    })[path.split('/').at(-1)]);
    const { unmount } = page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check connection and load models' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Prompt' }), { target: { value: 'The empty platform' } });
    const generate = screen.getByRole('button', { name: 'Generate with Runway credits' });
    fireEvent.click(generate);
    await screen.findByText('Submitted to Runway.');
    expect(generate).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt' }), { target: { value: 'A different scene' } });
    unmount();
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Check status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Media History' }));
    expect(await screen.findByRole('link', { name: 'Open result' })).toHaveAttribute('href', '/media/history?preview=video%3Aupload-example');
    const submits = api.mock.calls.filter(([path]) => path.endsWith('/generate'));
    expect(submits).toHaveLength(1);
    const submittedImport = api.mock.calls.find(([path]) => path.endsWith('/import'));
    expect(JSON.parse(submittedImport[1].body)).toEqual({ ...task, prompt: 'The empty platform' });
    expect(JSON.parse(submits[0][1].body)).toEqual({ kind: 'video', model: 'gen-4.5', prompt: 'The empty platform' });
  });

  it('removes the OAuth query before exchanging it and does not start a generation', async () => {
    window.history.replaceState(null, '', '/media/runway?code=synthetic&state=nonce');
    api.mockResolvedValue({ connected: true });
    page();
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(window.location.search).toBe('');
    expect(api.mock.calls[0][0]).toBe(`${root}/callback`);
  });
});
