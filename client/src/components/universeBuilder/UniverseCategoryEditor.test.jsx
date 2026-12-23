import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CategoryEditor } from './UniverseCategoryEditor';

const renderEditor = () => render(
  <CategoryEditor
    category="hats"
    variations={[{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora' }]}
    bucketKind="other"
    canPromote
    onChange={() => {}}
    onGenerate={() => {}}
    onPromote={() => {}}
    onAssignBucketKind={() => {}}
  />,
);

describe('CategoryEditor popovers', () => {
  it.each([
    ['Generate more variations', 'Generate more variations'],
    ['Assign bucket to a canon trunk', 'Move bucket to trunk'],
    ['Promote to canon — pick a trunk', 'Promote to canon as…'],
  ])('Escape closes "%s" and focuses its trigger', async (triggerName, popoverName) => {
    const user = userEvent.setup();
    renderEditor();
    const trigger = screen.getByRole('button', { name: triggerName });
    await user.click(trigger);
    await user.tab();
    expect(screen.getByRole('group', { name: popoverName })).toContainElement(document.activeElement);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: popoverName })).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
