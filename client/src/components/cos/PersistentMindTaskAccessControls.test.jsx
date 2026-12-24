import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import PersistentMindTaskAccessControls from './PersistentMindTaskAccessControls';
import { updateCosConfig } from '../../services/apiAgents.js';

vi.mock('../../services/apiAgents.js', () => ({ updateCosConfig: vi.fn() }));
vi.mock('../ui/Toast');

describe('PersistentMindTaskAccessControls', () => {
  it('adopts external Eidoverse grants so an unrelated toggle does not revoke them', async () => {
    updateCosConfig.mockResolvedValue({ persistentMindCapabilities: {} });
    const base = { schemaVersion: 12, createTasks: false };
    const { rerender } = render(<MemoryRouter><PersistentMindTaskAccessControls capabilities={base} /></MemoryRouter>);
    rerender(<MemoryRouter><PersistentMindTaskAccessControls capabilities={{ ...base, promoteEidoverseFoundations: true, installEidoverseControllers: true }} /></MemoryRouter>);
    const promote = screen.getByLabelText(/promoting Eidoverse foundations/);
    await waitFor(() => expect(promote).toBeChecked());
    fireEvent.click(screen.getByLabelText(/Allow mind to queue Agent Ops agent tasks/));
    await waitFor(() => expect(updateCosConfig).toHaveBeenCalled());
    expect(updateCosConfig.mock.calls[0][0].persistentMindCapabilities).toMatchObject({
      createTasks: true, promoteEidoverseFoundations: true, installEidoverseControllers: true,
    });
  });
});
