import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getDeathClock } from '../../../services/apiMeatspace.js';
import { getNetworkExposure } from '../../../services/apiSystem.js';
import socket from '../../../services/socket';
import DeathClockWidget from './DeathClockWidget';
import NetworkExposureWidget from './NetworkExposureWidget';

vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../../../services/apiMeatspace.js', () => ({ getDeathClock: vi.fn() }));
vi.mock('../../../services/apiSystem.js', () => ({ getNetworkExposure: vi.fn() }));

it('keeps Network Exposure visible after a failed read and retries it', async () => {
  getNetworkExposure.mockRejectedValue(new Error('Offline'));
  render(<MemoryRouter><NetworkExposureWidget /></MemoryRouter>);

  expect(await screen.findByText('Unavailable')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Network Exposure' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(getNetworkExposure).toHaveBeenCalledTimes(2));
});

it('offers a retry after a failed death-clock read and refreshes on socket changes', async () => {
  getDeathClock.mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({
    deathDate: '2100-01-01', percentComplete: 25,
  });
  render(<MemoryRouter><DeathClockWidget /></MemoryRouter>);

  expect(await screen.findByText('Unavailable')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('25% complete')).toBeInTheDocument();

  getDeathClock.mockResolvedValueOnce({ deathDate: '2100-01-01', percentComplete: 26 });
  await act(async () => { socket.emit('meatspace:death-clock:changed'); });
  expect(screen.getByText('26% complete')).toBeInTheDocument();
});
