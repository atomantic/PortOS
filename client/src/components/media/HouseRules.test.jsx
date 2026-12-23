import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { getProductionRules, setHouseRulesOffForProject } from '../../services/apiProductionRules';
import HouseRulesLine from './HouseRulesLine.jsx';

vi.mock('../../services/apiProductionRules', () => ({ getProductionRules: vi.fn(), setHouseRulesOffForProject: vi.fn() }));
const handlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({ default: { on: (event, fn) => handlers.set(event, fn), off: (event) => handlers.delete(event), emit: vi.fn(), connected: true } }));

const rule = { id: 'r1', text: 'Nobody speaks.', enabled: true };
const show = () => render(<MemoryRouter><HouseRulesLine kind="film" projectId="wr-1" /></MemoryRouter>);
beforeEach(() => { vi.clearAllMocks(); handlers.clear(); });

it('shows nothing without an enabled rule, and appears when one is switched on elsewhere', async () => {
  getProductionRules.mockResolvedValue({ rules: [{ ...rule, enabled: false }], projectsOff: [] });
  show();
  await waitFor(() => expect(getProductionRules).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('checkbox')).toBeNull();
  getProductionRules.mockResolvedValue({ rules: [rule], projectsOff: ['film:wr-1'] });
  await act(async () => { handlers.get('production-rules:changed')({}); });
  expect(await screen.findByRole('checkbox', { name: 'House rules in this film' })).not.toBeChecked();
});

it('switches the rules off for this film alone', async () => {
  getProductionRules.mockResolvedValue({ rules: [rule], projectsOff: ['music-video:other'] });
  setHouseRulesOffForProject.mockResolvedValue({});
  show();
  const box = await screen.findByRole('checkbox', { name: 'House rules in this film' });
  expect(box).toBeChecked();
  fireEvent.click(box);
  await waitFor(() => expect(box).not.toBeChecked());
  expect(setHouseRulesOffForProject).toHaveBeenCalledWith('film', 'wr-1', true, { silent: true });
});
