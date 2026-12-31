import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CategoryEditor } from './UniverseCategoryEditor';

let job = { status: 'queued', filename: null, error: null };
vi.mock('../../hooks/useMediaJobProgress', () => ({
  default: () => ({ progress: 0, step: 0, totalSteps: 0, currentImage: null, ...job }),
}));

beforeEach(() => {
  job = { status: 'queued', filename: null, error: null };
});

const renderEditor = (overrides = {}) => render(
  <CategoryEditor
    category="hats"
    variations={[{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora' }]}
    bucketKind="other"
    canPromote
    onChange={() => {}}
    onGenerate={() => {}}
    onPromote={() => {}}
    onAssignBucketKind={() => {}}
    {...overrides}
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

describe('VariationCard job settlement via EntryThumbSlot', () => {
  it('fires onJobCompleted once on completion even across parent re-renders and does not call onJobFailed', async () => {
    job = { status: 'completed', filename: 'fedora.png', error: null };
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    const props = {
      category: 'hats',
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
      onChange: () => {},
      pendingByEntryId: { v1: 'job-7' },
      onJobCompleted,
      onJobFailed,
    };
    const { rerender } = render(<CategoryEditor {...props} />);
    await waitFor(() => expect(onJobCompleted).toHaveBeenCalledWith('v1', 'fedora.png', 'job-7'));

    rerender(<CategoryEditor {...props} />);
    rerender(<CategoryEditor {...props} />);
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it('fires onJobFailed with error and never calls onJobCompleted on terminal failure', async () => {
    job = { status: 'failed', filename: null, error: 'backend offline' };
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    renderEditor({
      pendingByEntryId: { v1: 'job-8' },
      onJobCompleted,
      onJobFailed,
    });
    await waitFor(() => expect(onJobFailed).toHaveBeenCalledWith('v1', 'backend offline', 'job-8'));
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(onJobCompleted).not.toHaveBeenCalled();
  });

  it('falls back to terminal status when error is null on cancel', async () => {
    job = { status: 'canceled', filename: null, error: null };
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    renderEditor({
      pendingByEntryId: { v1: 'job-9' },
      onJobCompleted,
      onJobFailed,
    });
    await waitFor(() => expect(onJobFailed).toHaveBeenCalledWith('v1', 'canceled', 'job-9'));
    expect(onJobCompleted).not.toHaveBeenCalled();
  });
});

describe('CategoryEditor inline edit validation', () => {
  it('disables Save when label or prompt is cleared', async () => {
    const user = userEvent.setup();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Edit' }));

    const labelInput = screen.getByLabelText('Entry label');
    const promptInput = screen.getByLabelText('Prompt fragment');
    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn).toBeEnabled();

    await user.clear(labelInput);
    expect(saveBtn).toBeDisabled();

    await user.type(labelInput, 'Trilby');
    expect(saveBtn).toBeEnabled();

    await user.clear(promptInput);
    expect(saveBtn).toBeDisabled();
  });
});
