import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render as renderView, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinPersonas: vi.fn(),
  getActiveDigitalTwinPersona: vi.fn(),
  setActiveDigitalTwinPersona: vi.fn(),
  deleteDigitalTwinPersona: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../../services/socket';

import PersonasTab from './PersonasTab';
import {
  getDigitalTwinPersonas,
  getActiveDigitalTwinPersona,
  setActiveDigitalTwinPersona,
  deleteDigitalTwinPersona,
} from '../../../services/apiDigitalTwin.js';
import { pressControl } from '../../../test/pressControl.js';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

const PERSONA = { id: 'persona-1', name: 'Example Persona', instructions: 'Be brief.' };

beforeEach(() => {
  vi.clearAllMocks();
  getDigitalTwinPersonas.mockResolvedValue([PERSONA]);
  getActiveDigitalTwinPersona.mockResolvedValue({ id: PERSONA.id });
  setActiveDigitalTwinPersona.mockResolvedValue({});
});

describe('PersonasTab failed reads stay distinct from empty ones (#12783)', () => {
  it('shows a retryable error, not "No personas yet", when the persona list fails', async () => {
    const user = userEvent.setup();
    getDigitalTwinPersonas.mockRejectedValueOnce(new Error('personas offline'));
    render(<PersonasTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load personas — personas offline');
    expect(screen.queryByText(/No personas yet/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New Persona/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Persona')).toBeInTheDocument();
  });

  it('does not treat a failed active-pointer read as "nothing is active"', async () => {
    const user = userEvent.setup();
    getActiveDigitalTwinPersona.mockRejectedValueOnce(new Error('pointer offline'));
    render(<PersonasTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the active persona');
    // The toggle would otherwise read activeId=null and "activate" the already-active persona.
    expect(screen.queryByText('Example Persona')).not.toBeInTheDocument();
    expect(setActiveDigitalTwinPersona).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Persona')).toBeInTheDocument();
  });

  it('keeps the empty copy for a genuinely empty list', async () => {
    getDigitalTwinPersonas.mockResolvedValue([]);
    getActiveDigitalTwinPersona.mockResolvedValue(null);
    render(<PersonasTab />);

    expect(await screen.findByText(/No personas yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('PersonasTab change events', () => {
  it('re-reads personas when digital-twin:changed arrives, without a remount', async () => {
    render(<PersonasTab />);
    expect(await screen.findByText('Example Persona')).toBeInTheDocument();

    getDigitalTwinPersonas.mockResolvedValue([PERSONA, { id: 'persona-2', name: 'Synced Persona', instructions: 'x' }]);
    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(await screen.findByText('Synced Persona')).toBeInTheDocument();
  });
});

describe('PersonasTab keyboard focus', () => {
  const button = (name, index = 0) => screen.getAllByRole('button', { name })[index];

  it('opens Edit on the name and returns to the same Edit button', async () => {
    const user = userEvent.setup();
    render(<PersonasTab />);
    await screen.findByText('Example Persona');
    await pressControl(user, button(/^Edit persona/));
    expect(screen.getByLabelText('Name')).toHaveFocus();
    await pressControl(user, button('Cancel'));
    expect(button(/^Edit persona/)).toHaveFocus();
  });

  it('returns to Delete after Cancel, keeps the question after a failure and goes to the list after a delete', async () => {
    getDigitalTwinPersonas.mockResolvedValue([PERSONA, { ...PERSONA, id: 'persona-2', name: 'Second Persona' }]);
    const user = userEvent.setup();
    render(<PersonasTab />);
    await screen.findByText('Example Persona');
    await pressControl(user, button(/^Delete persona/));
    await pressControl(user, button('Cancel'));
    expect(button(/^Delete persona/)).toHaveFocus();

    await user.keyboard('{Enter}');
    deleteDigitalTwinPersona.mockRejectedValueOnce(new Error('offline'));
    await pressControl(user, button('Delete'));
    expect(button('Delete')).toHaveFocus();
    deleteDigitalTwinPersona.mockResolvedValueOnce({});
    await user.keyboard('{Enter}');
    expect(screen.queryByText('Example Persona')).toBeNull();
    expect(screen.getByRole('group', { name: 'Personas' })).toHaveFocus();
  });

  it('goes to Voice calibration after Clear', async () => {
    getDigitalTwinPersonas.mockResolvedValue([{ ...PERSONA, traitAdjustments: { formality: 3 } }]);
    const user = userEvent.setup();
    render(<PersonasTab />);
    await screen.findByText('Example Persona');
    await user.click(button(/^Edit persona/));
    await pressControl(user, button('Clear'));
    expect(button(/^Voice calibration/)).toHaveFocus();
  });

  it('leaves focus alone after a mouse click', async () => {
    const user = userEvent.setup();
    render(<PersonasTab />);
    await screen.findByText('Example Persona');
    await user.click(button(/^Edit persona/));
    expect(screen.getByLabelText('Name')).not.toHaveFocus();
  });
});

describe('PersonasTab unsaved text', () => {
  const second = { id: 'persona-2', name: 'Second Persona', instructions: 'Be warm.' };

  it('asks before the Edit of another persona or another page drops it', async () => {
    getDigitalTwinPersonas.mockResolvedValue([PERSONA, second]);
    const user = userEvent.setup();
    renderView(
      <MemoryRouter initialEntries={['/digital-twin/personas']}>
        <Link to="/other">Leave</Link>
        <Routes>
          <Route path="/digital-twin/personas" element={<PersonasTab />} />
          <Route path="/other" element={<p>Other page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Edit persona Example Persona' }));
    await user.type(screen.getByLabelText('Instructions'), ' Lead with the answer.');
    for (const control of [() => screen.getByRole('button', { name: 'Edit persona Second Persona' }), () => screen.getByRole('link', { name: 'Leave' })]) {
      await user.click(control());
      await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
      expect(screen.getByLabelText('Instructions')).toHaveValue('Be brief. Lead with the answer.');
    }
    await user.click(screen.getByRole('button', { name: 'Edit persona Second Persona' }));
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText('Instructions')).toHaveValue('Be warm.');
    // Nothing typed in this one, so nothing is asked.
    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
  });
});

it('keeps the open editor, and asks before it is dropped, when a later read fails', async () => {
  const user = userEvent.setup();
  renderView(
    <MemoryRouter initialEntries={['/digital-twin/personas']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/personas" element={<PersonasTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: 'Edit persona Example Persona' }));
  await user.type(screen.getByLabelText('Instructions'), ' Lead with the answer.');
  getDigitalTwinPersonas.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { socket.emit('digital-twin:changed', {}); });

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load personas — offline');
  expect(screen.getByLabelText('Instructions')).toHaveValue('Be brief. Lead with the answer.');
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});
