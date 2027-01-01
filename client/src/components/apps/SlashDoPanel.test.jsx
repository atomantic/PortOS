import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import SlashDoPanel from './SlashDoPanel';
import { createSlashdoTask } from '../../services/apiAgents.js';
import { slashdoLabel } from '../../lib/slashdoCatalog';

vi.mock('../../services/apiAgents.js', () => ({ createSlashdoTask: vi.fn() }));
vi.mock('../../hooks/useRunWithPicker.js', () => ({ default: () => ({ pin: {}, selectorProps: {} }) }));
vi.mock('../ProviderModelSelector', () => ({ default: () => null }));
vi.mock('./SlashDoRunDrawer', async () => {
  const React = await import('react');
  return { default: ({ onQueued }) => React.createElement('button', { onClick: () => onQueued({ id: 'task-drawer' }) }, 'Drawer queue') };
});

// Shows where the router landed after a queue so each test can assert the target.
function Location() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{`${pathname}${search}`}</output>;
}

const renderPanel = () => render(<MemoryRouter initialEntries={['/apps/example']}>
  <SlashDoPanel appId="example" appName="Example" appType="web" />
  <Location />
</MemoryRouter>);

describe('SlashDoPanel queue destination', () => {
  beforeEach(() => createSlashdoTask.mockReset());

  it('opens the queued task when a direct run is queued', async () => {
    createSlashdoTask.mockResolvedValue({ id: 'task-direct' });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: slashdoLabel('push') }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/cos/tasks?task=task-direct'));
  });

  it('opens the queued task when a configurable command is queued from its drawer', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: slashdoLabel('next') }));
    fireEvent.click(await screen.findByRole('button', { name: 'Drawer queue' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/cos/tasks?task=task-drawer'));
  });
});
