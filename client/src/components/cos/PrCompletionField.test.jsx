import { useState } from 'react';
import { expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import PrCompletionField from './PrCompletionField';
import { CLAIM_PR_COMPLETION_OPTIONS, TASK_PR_COMPLETION_OPTIONS } from './constants';

function Form({ options }) {
  const [value, setValue] = useState('review-then-merge');
  return <PrCompletionField value={value} options={options} onChange={setValue} />;
}

it('says what the picked choice does and explains every choice behind the info icon', () => {
  render(<Form options={CLAIM_PR_COMPLETION_OPTIONS} />);
  const select = screen.getByLabelText('After opening PR');
  for (const { value, description } of CLAIM_PR_COMPLETION_OPTIONS) {
    fireEvent.change(select, { target: { value } });
    expect(select).toHaveAccessibleDescription(description);
  }

  const infoButton = screen.getByRole('button', { name: 'What each choice does' });
  expect(infoButton.className).toContain('min-h-[44px]');
  expect(infoButton.className).toContain('min-w-[44px]');
  expect(infoButton.className).not.toContain('-my-[15px]');
  expect(select.parentElement).toContainElement(infoButton);
  fireEvent.click(infoButton);
  const help = within(screen.getByRole('tooltip'));
  expect(help.getAllByRole('term').map(term => term.textContent)).toEqual(CLAIM_PR_COMPLETION_OPTIONS.map(option => option.label));
  expect(help.getAllByRole('definition').map(definition => definition.textContent)).toEqual(CLAIM_PR_COMPLETION_OPTIONS.map(option => option.description));
});

it('tells a claim that its reviewers read a PR that stays open, and any other task that nobody does', () => {
  const describe = (options, value) => options.find(option => option.value === value).description;
  for (const value of ['leave-open', 'draft']) {
    expect(describe(CLAIM_PR_COMPLETION_OPTIONS, value)).toMatch(/^Your reviewers read the change/);
    expect(describe(TASK_PR_COMPLETION_OPTIONS, value)).toMatch(/No reviewer reads it/);
  }
});
