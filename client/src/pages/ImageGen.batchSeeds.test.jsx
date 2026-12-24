import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadImageGenPage, renderImageGenPage, resetImageGenMockState, state } from '../test/imageGenPageMocks.jsx';

await loadImageGenPage();

const setField = (name, value) => {
  fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });
  fireEvent.blur(screen.getByRole('spinbutton', { name }));
};

describe('Image Gen batch seeds', () => {
  beforeEach(() => {
    resetImageGenMockState();
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    state.generateImage.mockImplementation(async (body) => ({ jobId: `job-${body.seed ?? 'random'}` }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it('queues each render of a seeded batch with the next seed', async () => {
    await renderImageGenPage('/media/image', { strict: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    setField('Seed', '1234');
    setField('Batch size', '4');
    expect(screen.getByText('seeds 1234 to 1237')).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate/ })); });
    await waitFor(() => expect(state.generateImage).toHaveBeenCalledTimes(4));
    expect(state.generateImage.mock.calls.map(([body]) => body.seed)).toEqual([1234, 1235, 1236, 1237]);
  });

  it('keeps a single seeded render on the entered seed', async () => {
    await renderImageGenPage('/media/image', { strict: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    setField('Seed', '1234');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate/ })); });
    await waitFor(() => expect(state.generateImage).toHaveBeenCalledTimes(1));
    expect(state.generateImage.mock.calls[0][0].seed).toBe(1234);
    expect(screen.queryByText(/^seeds /)).not.toBeInTheDocument();
  });

  it('sends no seed for a cloud batch, whose form has no seed field', async () => {
    state.settings = { imageGen: { mode: 'local', local: { pythonPath: '/fake/python' }, codex: { enabled: true } } };
    await renderImageGenPage('/media/image?seed=1234', { strict: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Codex' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    setField('Batch size', '3');
    expect(screen.queryByText(/^seeds /)).not.toBeInTheDocument();

    const generate = screen.getByRole('button', { name: /^Generate/ });
    await waitFor(() => expect(generate).toBeEnabled());
    await act(async () => { fireEvent.click(generate); });
    await waitFor(() => expect(state.generateImage).toHaveBeenCalledTimes(3));
    expect(state.generateImage.mock.calls.map(([body]) => [body.mode, body.seed])).toEqual(Array(3).fill(['codex', undefined]));
  });

  it('leaves an unseeded batch to the backend', async () => {
    await renderImageGenPage('/media/image', { strict: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Prompt', exact: true }), { target: { value: 'A lighthouse' } });
    setField('Batch size', '3');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Generate/ })); });
    await waitFor(() => expect(state.generateImage).toHaveBeenCalledTimes(3));
    expect(state.generateImage.mock.calls.map(([body]) => body.seed)).toEqual([undefined, undefined, undefined]);
  });
});
