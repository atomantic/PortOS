import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { createProductionRule, dismissRuleSuggestion, getProductionRules, setHouseRulesOffForProject } from '../../services/apiProductionRules';
import HouseRulesLine from './HouseRulesLine.jsx';

vi.mock('../../services/apiProductionRules', () => ({
  getProductionRules: vi.fn(), setHouseRulesOffForProject: vi.fn(), createProductionRule: vi.fn(async () => ({})), dismissRuleSuggestion: vi.fn(async () => ({})),
}));
const handlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({ default: { on: (event, fn) => handlers.set(event, fn), off: (event) => handlers.delete(event), emit: vi.fn(), connected: true } }));

const rule = { id: 'r1', text: 'Nobody speaks.', enabled: true };
const show = () => render(<MemoryRouter><HouseRulesLine kind="film" projectId="wr-1" /></MemoryRouter>);
beforeEach(() => { vi.clearAllMocks(); handlers.clear(); });

it('shows nothing without an enabled rule, and appears when one is switched on elsewhere', async () => {
  getProductionRules.mockResolvedValue({ rules: [{ ...rule, enabled: false }], projectsOff: [], suggestions: [] });
  show();
  await waitFor(() => expect(getProductionRules).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('checkbox')).toBeNull();
  getProductionRules.mockResolvedValue({ rules: [rule], projectsOff: ['film:wr-1'], suggestions: [] });
  await act(async () => { handlers.get('production-rules:changed')({}); });
  expect(await screen.findByRole('checkbox', { name: 'House rules in this film' })).not.toBeChecked();
});

it('switches the rules off for this film alone', async () => {
  getProductionRules.mockResolvedValue({ rules: [rule], projectsOff: ['music-video:other'], suggestions: [] });
  setHouseRulesOffForProject.mockResolvedValue({});
  show();
  const box = await screen.findByRole('checkbox', { name: 'House rules in this film' });
  expect(box).toBeChecked();
  fireEvent.click(box);
  await waitFor(() => expect(box).not.toBeChecked());
  expect(setHouseRulesOffForProject).toHaveBeenCalledWith('film', 'wr-1', true, { silent: true });
});

it('offers a suggested rule to add with changed words or to dismiss, then reads the list again', async () => {
  const suggestion = { reason: 'talking-mouth', label: 'Talking mouth', takes: 6, projects: 2, rule: { text: 'Mouths stay closed.', appliesTo: 'clip', tags: ['silent'] } };
  getProductionRules.mockResolvedValueOnce({ rules: [], projectsOff: [], suggestions: [] }).mockResolvedValue({ rules: [], projectsOff: [], suggestions: [suggestion] });
  show();
  await waitFor(() => expect(getProductionRules).toHaveBeenCalledTimes(1));
  await act(async () => { handlers.get('production-rules:reasons')({}); });
  expect(await screen.findByText(/turned down 6 takes in 2 projects/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'House rule' }), { target: { value: 'Nobody talks.' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
  expect(createProductionRule).toHaveBeenCalledWith({ text: 'Nobody talks.', appliesTo: 'clip', tags: ['silent'], source: { by: 'suggestion', reason: 'talking-mouth' } }, { silent: true });
  getProductionRules.mockResolvedValue({ rules: [], projectsOff: [], suggestions: [] });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); });
  expect(dismissRuleSuggestion).toHaveBeenCalledWith('talking-mouth', { silent: true });
  await waitFor(() => expect(screen.queryByText(/turned down/)).toBeNull());
});
