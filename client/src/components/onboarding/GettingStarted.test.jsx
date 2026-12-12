import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { getGettingStarted } from '../../services/apiAppShell.js';
import socket from '../../services/socket';
import GettingStarted from './GettingStarted';

vi.mock('../../services/apiAppShell.js', async importOriginal => ({
  ...await importOriginal(),
  getGettingStarted: vi.fn(),
}));

vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  const socket = new EventEmitter();
  return { default: Object.assign(socket, { emit: vi.fn(socket.emit.bind(socket)) }) };
});

it('updates the provider checklist when readiness changes', async () => {
  const provider = { id: 'provider', title: 'AI provider', proactive: true };
  getGettingStarted.mockResolvedValue({ recipes: [{ ...provider, state: 'not_set_up' }] });
  const { unmount } = render(<MemoryRouter><GettingStarted compact /></MemoryRouter>);
  expect(await screen.findByText('Not set up')).toBeInTheDocument();
  expect(socket.emit).toHaveBeenCalledWith('provider-readiness:subscribe');

  getGettingStarted.mockResolvedValue({ recipes: [{ ...provider, state: 'configured' }] });
  await act(async () => { socket.emit('provider-readiness:changed', {}); });
  expect(screen.getByText('Configured')).toBeInTheDocument();

  unmount();
  expect(socket.emit).toHaveBeenCalledWith('provider-readiness:unsubscribe');
});
