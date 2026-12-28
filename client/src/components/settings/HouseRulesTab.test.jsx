import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { createProductionRule, deleteProductionRule, getKeepRates, getProductionRules, updateProductionRule } from '../../services/apiProductionRules';
import userEvent from '@testing-library/user-event';
import useBusyControlFocus from '../../hooks/useBusyControlFocus.js';
import { pressControl } from '../../test/pressControl.js';
import HouseRulesTab from './HouseRulesTab.jsx';

vi.mock('../../services/apiProductionRules', () => ({
  getProductionRules: vi.fn(), createProductionRule: vi.fn(), updateProductionRule: vi.fn(), deleteProductionRule: vi.fn(async () => null), getKeepRates: vi.fn(), dismissRuleSuggestion: vi.fn(),
}));

const rule = { id: 'r1', text: 'Mouths stay closed.', appliesTo: 'clip', tags: ['silent'], enabled: true, source: { by: 'suggestion', reason: 'talking-mouth' }, takes: 7 };
beforeEach(() => {
  getProductionRules.mockResolvedValue({ rules: [rule], projectsOff: [], suggestions: [] });
  updateProductionRule.mockImplementation(async (_id, patch) => ({ rule: { ...rule, ...patch, takes: undefined } }));
  getKeepRates.mockResolvedValue({
    days: 90, minimum: 20, stills: [], noModel: { stills: 0, clips: 3 },
    clips: [{ model: 'model-a', takes: 40, kept: 10 }, { model: 'model-b', takes: 19, kept: 19 }],
  });
});

it('changes a rule in place and says which takes led to it', async () => {
  render(<HouseRulesTab />);
  const row = within(await screen.findByRole('list', { name: 'House rules' }));
  expect(row.getByText(/From 7 takes turned down for .Talking mouth/)).toBeInTheDocument();
  await act(async () => { fireEvent.click(row.getByRole('checkbox', { name: /Leave out of shots/ })); });
  expect(updateProductionRule).toHaveBeenLastCalledWith('r1', { tags: [] }, { silent: true });
  const text = row.getByRole('textbox', { name: 'Rule text' });
  fireEvent.change(text, { target: { value: 'Nobody talks.' } });
  await act(async () => { fireEvent.blur(text); });
  expect(updateProductionRule).toHaveBeenLastCalledWith('r1', { text: 'Nobody talks.' }, { silent: true });
  await act(async () => { fireEvent.click(row.getByRole('button', { name: /Delete rule/ })); });
  await act(async () => { fireEvent.click(row.getByRole('button', { name: 'Delete' })); });
  expect(deleteProductionRule).toHaveBeenCalledWith('r1', { silent: true });
  await waitFor(() => expect(screen.getByText('No rules yet.')).toBeInTheDocument());
});

it('cancels deleting a rule with Escape and returns focus to the delete button', async () => {
  function Settings() {
    useBusyControlFocus();
    return <HouseRulesTab />;
  }
  const user = userEvent.setup();
  deleteProductionRule.mockClear();
  render(<Settings />);
  const remove = await screen.findByRole('button', { name: /Delete rule/ });

  await pressControl(user, remove);
  expect(screen.getByRole('group', { name: 'Delete this rule?' })).toHaveFocus();
  await user.keyboard('{Escape}');

  expect(screen.queryByRole('group', { name: 'Delete this rule?' })).toBeNull();
  expect(remove).toHaveFocus();
  expect(deleteProductionRule).not.toHaveBeenCalled();
});

it('adds an own rule and shows no rate for a model with too few takes', async () => {
  createProductionRule.mockImplementation(async (input) => ({ rule: { ...input, id: 'r2', enabled: true } }));
  render(<HouseRulesTab />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'New rule' }), { target: { value: 'No fog.' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add rule' })); });
  expect(createProductionRule).toHaveBeenCalledWith({ text: 'No fog.', appliesTo: 'both', tags: [], source: { by: 'owner' } }, { silent: true });
  expect(await screen.findByDisplayValue('No fog.')).toBeInTheDocument();
  expect(screen.getByRole('row', { name: 'model-a 40 10 25%' })).toBeInTheDocument();
  expect(screen.getByRole('row', { name: 'model-b 19 19 too few' })).toBeInTheDocument();
  expect(screen.getByText('3 more takes with no recorded model.')).toBeInTheDocument();
});

it('says that an emptied rule was not saved, and keeps the rule', async () => {
  updateProductionRule.mockClear();
  render(<HouseRulesTab />);
  const text = await screen.findByRole('textbox', { name: 'Rule text' });
  fireEvent.change(text, { target: { value: ' ' } });
  fireEvent.blur(text);
  expect(updateProductionRule).not.toHaveBeenCalled();
  expect(text).toHaveValue(rule.text);
  expect(screen.getByRole('alert')).toHaveTextContent('A rule needs text, so the old text is back. To remove the rule, delete it.');
  fireEvent.change(text, { target: { value: 'Nobody talks.' } });
  expect(screen.queryByRole('alert')).toBeNull();
});
