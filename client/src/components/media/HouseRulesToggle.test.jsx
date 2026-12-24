import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { getProductionRules } from '../../services/apiProductionRules';
import ModelInputPreview from './ModelInputPreview.jsx';

vi.mock('../../services/apiProductionRules', () => ({ getProductionRules: vi.fn() }));

const show = (preview, on = true, onChange = vi.fn()) => <ModelInputPreview prompt="A pier" preview={preview} houseRules={{ on, onChange }} />;
const rules = { id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' };

it('switches and opens the house rules in one control, beside the chips of the other additions', () => {
  const onChange = vi.fn();
  const sent = { sentPrompt: 'A pier\n\nNobody speaks.', promptAdditions: [{ id: 'cast', label: 'Cast', text: 'Two people' }, rules] };
  const { rerender } = render(show({ preview: sent }, true, onChange));
  expect(screen.getAllByText(/House rules/)).toHaveLength(1);
  expect(screen.getByRole('button', { name: '+ Cast' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Read house rules' }));
  expect(screen.getByText('Nobody speaks.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: 'House rules' }));
  expect(onChange).toHaveBeenCalledWith(false);
  // Left out, and while the next preview is read: the control stays, and so does what it leaves out.
  rerender(show({ preview: null }, false, onChange));
  expect(screen.getByRole('checkbox', { name: /left out of this render/ })).not.toBeChecked();
  expect(screen.getByText('Nobody speaks.')).toBeInTheDocument();
});

// Uniquely catches a prompt that is too long only because of the rules, with no way to leave them out.
it('can leave the rules out when the preview is refused, on an install that has one', async () => {
  const refused = { error: 'The prompt is 2,060 characters; this model takes 2,000.' };
  getProductionRules.mockResolvedValue({ rules: [{ id: 'r', enabled: true }] });
  const { unmount } = render(show(refused));
  expect(await screen.findByRole('checkbox', { name: 'House rules' })).toBeChecked();
  unmount();
  getProductionRules.mockResolvedValue({ rules: [] });
  render(show(refused));
  await vi.waitFor(() => expect(getProductionRules).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('checkbox')).toBeNull();
});
