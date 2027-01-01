import { StrictMode, useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CategoryEditor } from './UniverseCategoryEditor';

let job = { status: 'queued', filename: null, error: null };
let jobsById = {};
let activeSubscriptions = 0;
let totalSubscriptionMounts = 0;
vi.mock('../../hooks/useMediaJobProgress', () => ({
  default: (jobId) => {
    useEffect(() => {
      if (!jobId) return undefined;
      activeSubscriptions += 1;
      totalSubscriptionMounts += 1;
      return () => { activeSubscriptions -= 1; };
    }, [jobId]);
    return {
      progress: 0,
      step: 0,
      totalSteps: 0,
      currentImage: null,
      ...(jobsById[jobId] ?? job),
    };
  },
}));

beforeEach(() => {
  job = { status: 'queued', filename: null, error: null };
  jobsById = {};
  activeSubscriptions = 0;
  totalSubscriptionMounts = 0;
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

  it('settles completion immediately while editing and keeps a single subscription across display/edit modes', async () => {
    const user = userEvent.setup();
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    const baseProps = {
      category: 'hats',
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
      onChange: () => {},
      pendingByEntryId: { v1: 'job-edit-ok' },
      onJobCompleted,
      onJobFailed,
    };

    const { rerender } = render(<CategoryEditor {...baseProps} />);
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Entry label')).toBeInTheDocument();
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);

    job = { status: 'completed', filename: 'edited-fedora.png', error: null };
    rerender(<CategoryEditor {...baseProps} />);
    await waitFor(() =>
      expect(onJobCompleted).toHaveBeenCalledWith('v1', 'edited-fedora.png', 'job-edit-ok'),
    );
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();

    // Exiting edit mode must keep the single subscription intact and not re-fire settlement.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it('settles failure immediately while editing without waiting for cancel/exit', async () => {
    const user = userEvent.setup();
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    const baseProps = {
      category: 'hats',
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
      onChange: () => {},
      pendingByEntryId: { v1: 'job-edit-fail' },
      onJobCompleted,
      onJobFailed,
    };

    const { rerender } = render(<CategoryEditor {...baseProps} />);
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Entry label')).toBeInTheDocument();

    job = { status: 'failed', filename: null, error: 'OOM on worker' };
    rerender(<CategoryEditor {...baseProps} />);
    await waitFor(() =>
      expect(onJobFailed).toHaveBeenCalledWith('v1', 'OOM on worker', 'job-edit-fail'),
    );
    expect(onJobFailed).toHaveBeenCalledTimes(1);
    expect(onJobCompleted).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onJobFailed).toHaveBeenCalledTimes(1);
  });

  it('preserves exact entry/job identity across multiple rows and sibling queue advancement', async () => {
    jobsById = {
      'job-a1': { status: 'completed', filename: 'fedora-1.png', error: null },
      'job-b1': { status: 'queued', filename: null, error: null },
    };
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    const variations = [
      { id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true },
      { id: 'v2', label: 'Beret', prompt: 'a wool beret', locked: true },
    ];
    const baseProps = {
      category: 'hats',
      variations,
      onChange: () => {},
      onJobCompleted,
      onJobFailed,
    };

    const { rerender } = render(
      <CategoryEditor {...baseProps} pendingByEntryId={{ v1: 'job-a1', v2: 'job-b1' }} />,
    );
    await waitFor(() =>
      expect(onJobCompleted).toHaveBeenCalledWith('v1', 'fedora-1.png', 'job-a1'),
    );
    expect(onJobCompleted).toHaveBeenCalledTimes(1);

    // Advance v1 directly to its next queued sibling job while v2 fails.
    jobsById = {
      'job-a2': { status: 'completed', filename: 'fedora-2.png', error: null },
      'job-b1': { status: 'failed', filename: null, error: 'timeout' },
    };
    rerender(
      <CategoryEditor {...baseProps} pendingByEntryId={{ v1: 'job-a2', v2: 'job-b1' }} />,
    );
    await waitFor(() => {
      expect(onJobCompleted).toHaveBeenCalledWith('v1', 'fedora-2.png', 'job-a2');
      expect(onJobFailed).toHaveBeenCalledWith('v2', 'timeout', 'job-b1');
    });
    expect(onJobCompleted).toHaveBeenCalledTimes(2);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
  });

  it('fires completion and failure once per job even when parent passes fresh inline callbacks', async () => {
    const completedCalls = [];
    const failedCalls = [];
    const baseProps = {
      category: 'hats',
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
      onChange: () => {},
    };

    job = { status: 'completed', filename: 'fedora.png', error: null };
    const { rerender } = render(
      <CategoryEditor
        {...baseProps}
        pendingByEntryId={{ v1: 'job-inline-ok' }}
        onJobCompleted={(...args) => completedCalls.push(args)}
        onJobFailed={(...args) => failedCalls.push(args)}
      />,
    );
    await waitFor(() => expect(completedCalls).toHaveLength(1));
    expect(completedCalls[0]).toEqual(['v1', 'fedora.png', 'job-inline-ok']);

    // Re-render with brand-new inline arrow references while same job stays pinned.
    rerender(
      <CategoryEditor
        {...baseProps}
        pendingByEntryId={{ v1: 'job-inline-ok' }}
        onJobCompleted={(...args) => completedCalls.push(args)}
        onJobFailed={(...args) => failedCalls.push(args)}
      />,
    );
    expect(completedCalls).toHaveLength(1);
    expect(failedCalls).toHaveLength(0);

    // Same invariance for terminal failure with fresh inline callbacks.
    job = { status: 'failed', filename: null, error: 'crash' };
    rerender(
      <CategoryEditor
        {...baseProps}
        pendingByEntryId={{ v1: 'job-inline-fail' }}
        onJobCompleted={(...args) => completedCalls.push(args)}
        onJobFailed={(...args) => failedCalls.push(args)}
      />,
    );
    await waitFor(() => expect(failedCalls).toHaveLength(1));
    expect(failedCalls[0]).toEqual(['v1', 'crash', 'job-inline-fail']);

    rerender(
      <CategoryEditor
        {...baseProps}
        pendingByEntryId={{ v1: 'job-inline-fail' }}
        onJobCompleted={(...args) => completedCalls.push(args)}
        onJobFailed={(...args) => failedCalls.push(args)}
      />,
    );
    expect(failedCalls).toHaveLength(1);
  });

  it('fences terminal completion and failure to once per job under React StrictMode mount', async () => {
    const onJobCompleted = vi.fn();
    const onJobFailed = vi.fn();
    job = { status: 'completed', filename: 'strict.png', error: null };

    const { unmount } = render(
      <StrictMode>
        <CategoryEditor
          category="hats"
          variations={[{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }]}
          onChange={() => {}}
          pendingByEntryId={{ v1: 'job-strict-ok' }}
          onJobCompleted={onJobCompleted}
          onJobFailed={onJobFailed}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(onJobCompleted).toHaveBeenCalledWith('v1', 'strict.png', 'job-strict-ok'));
    expect(onJobCompleted).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();
    unmount();

    job = { status: 'failed', filename: null, error: 'strict-fail' };
    render(
      <StrictMode>
        <CategoryEditor
          category="hats"
          variations={[{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }]}
          onChange={() => {}}
          pendingByEntryId={{ v1: 'job-strict-fail' }}
          onJobCompleted={onJobCompleted}
          onJobFailed={onJobFailed}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(onJobFailed).toHaveBeenCalledWith('v1', 'strict-fail', 'job-strict-fail'));
    expect(onJobFailed).toHaveBeenCalledTimes(1);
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

  it('omits thumbnail render/preview actions in edit mode with no pending job so an unsaved draft cannot trigger an old-prompt render', async () => {
    const user = userEvent.setup();
    const onRenderVariation = vi.fn();
    const onPreviewVariation = vi.fn();
    renderEditor({
      canRender: true,
      onRenderVariation,
      onPreviewVariation,
    });

    // Display mode exposes the empty-slot render button.
    expect(screen.getByRole('button', { name: 'Render image for this item' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const promptInput = screen.getByLabelText('Prompt fragment');
    await user.clear(promptInput);
    await user.type(promptInput, 'a brand-new unsaved draft prompt');

    // Edit mode with no pending job must not expose any render or preview action.
    expect(screen.queryByRole('button', { name: 'Render image for this item' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Generate image/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Preview/i })).toBeNull();
    expect(onRenderVariation).not.toHaveBeenCalled();
    expect(onPreviewVariation).not.toHaveBeenCalled();
  });

  it('omits thumbnail preview action in edit mode for a rendered variation with no pending job', async () => {
    const user = userEvent.setup();
    const onRenderVariation = vi.fn();
    const onPreviewVariation = vi.fn();
    renderEditor({
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', imageRefs: ['fedora.png'] }],
      canRender: true,
      onRenderVariation,
      onPreviewVariation,
    });

    expect(screen.getByRole('button', { name: 'Preview Fedora render' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('button', { name: 'Preview Fedora render' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Render image for this item' })).toBeNull();
    expect(onPreviewVariation).not.toHaveBeenCalled();
    expect(onRenderVariation).not.toHaveBeenCalled();
  });

  it('returns to actionless edit state once an in-flight job clears while still editing a draft', async () => {
    const user = userEvent.setup();
    const onRenderVariation = vi.fn();
    const onPreviewVariation = vi.fn();
    const onJobCompleted = vi.fn();
    const baseProps = {
      category: 'hats',
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
      onChange: () => {},
      canRender: true,
      onRenderVariation,
      onPreviewVariation,
      onJobCompleted,
    };

    const { rerender } = render(
      <CategoryEditor {...baseProps} pendingByEntryId={{ v1: 'job-clear-in-edit' }} />,
    );
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const promptInput = screen.getByLabelText('Prompt fragment');
    await user.clear(promptInput);
    await user.type(promptInput, 'edited draft while rendering');
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);
    expect(screen.queryByRole('button', { name: 'Render image for this item' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Preview/i })).toBeNull();

    // Job settles and parent clears pendingByEntryId while user is still editing.
    job = { status: 'completed', filename: 'fedora.png', error: null };
    rerender(<CategoryEditor {...baseProps} pendingByEntryId={{ v1: 'job-clear-in-edit' }} />);
    await waitFor(() =>
      expect(onJobCompleted).toHaveBeenCalledWith('v1', 'fedora.png', 'job-clear-in-edit'),
    );

    rerender(<CategoryEditor {...baseProps} pendingByEntryId={{}} />);
    expect(activeSubscriptions).toBe(0);
    expect(screen.getByLabelText('Prompt fragment')).toHaveValue('edited draft while rendering');
    expect(screen.queryByRole('button', { name: 'Render image for this item' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Preview/i })).toBeNull();
    expect(onRenderVariation).not.toHaveBeenCalled();
    expect(onPreviewVariation).not.toHaveBeenCalled();
  });

  it('preserves stable row identity and active edit target across sibling removals and label edits', async () => {
    const user = userEvent.setup();
    function StatefulCategory() {
      const [variations, setVariations] = useState([
        { id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true },
        { id: 'v2', label: 'Beret', prompt: 'a wool beret', locked: true },
      ]);
      return <CategoryEditor category="hats" variations={variations} onChange={setVariations} />;
    }

    render(<StatefulCategory />);
    const beretRow = screen.getByText('Beret').closest('li');
    expect(beretRow).not.toBeNull();

    // Open edit mode on Beret, edit its label, then delete Fedora above it.
    await user.click(screen.getAllByRole('button', { name: 'Edit' })[1]);
    const labelInput = screen.getByLabelText('Entry label');
    expect(labelInput).toHaveValue('Beret');
    await user.clear(labelInput);
    await user.type(labelInput, 'Velvet Beret');

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    const confirmGroup = screen.getByRole('group', { name: 'Remove "Fedora"?' });
    await user.click(within(confirmGroup).getByRole('button', { name: 'Remove' }));
    expect(screen.getByLabelText('Entry label')).toHaveValue('Velvet Beret');
    expect(screen.getByLabelText('Entry label').closest('li')).toBe(beretRow);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Velvet Beret')).toBeInTheDocument();
    expect(screen.queryByText('Fedora')).toBeNull();
    expect(screen.getByText('Velvet Beret').closest('li')).toBe(beretRow);
  });
});

describe('CategoryEditor deletion confirmation guards', () => {
  it('opens InlineConfirmRow with category name, variation count, and locked count before calling onRemove', async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    renderEditor({
      category: 'sky_ships',
      canRemove: true,
      onRemove,
      variations: [
        { id: 'v1', label: 'Dirigible', prompt: 'brass airship', locked: true },
        { id: 'v2', label: 'Skiff', prompt: 'light glider', locked: false },
      ],
    });

    const trashBtn = screen.getByRole('button', { name: 'Remove category' });
    await user.click(trashBtn);
    expect(onRemove).not.toHaveBeenCalled();

    const confirmGroup = screen.getByRole('group', { name: /Remove category "sky ships"\?/i });
    expect(confirmGroup).toHaveTextContent('2 variations (1 locked) will be removed.');
    expect(confirmGroup).toHaveFocus();
    const confirmBtn = within(confirmGroup).getByRole('button', { name: 'Remove category' });
    expect(confirmBtn).not.toHaveFocus();

    await user.click(confirmBtn);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('closes category confirmation on Cancel or Escape and restores focus to the Remove category button', async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    renderEditor({
      category: 'custom_hats',
      canRemove: true,
      onRemove,
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'felt fedora', locked: false }],
    });

    const trashBtn = screen.getByRole('button', { name: 'Remove category' });
    await user.click(trashBtn);
    expect(screen.getByRole('group', { name: /Remove category "custom hats"\?/i })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Remove category "custom hats"\?/i })).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
    await waitFor(() => expect(trashBtn).toHaveFocus());

    await user.click(trashBtn);
    expect(screen.getByRole('group', { name: /Remove category "custom hats"\?/i })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: /Remove category "custom hats"\?/i })).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
    await waitFor(() => expect(trashBtn).toHaveFocus());
  });

  it('guards locked and rendered variation removal in EntryCard footer while removing unlocked unrendered variations immediately', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const variations = [
      { id: 'v1', label: 'Locked Fedora', prompt: 'a felt fedora', locked: true, imageRefs: ['a.png', 'b.png'] },
      { id: 'v2', label: 'Rendered Beret', prompt: 'a wool beret', locked: false, imageRefs: ['c.png'] },
      { id: 'v3', label: 'Draft Cap', prompt: 'a canvas cap', locked: false, imageRefs: [] },
    ];
    renderEditor({ variations, onChange });

    const removeButtons = screen.getAllByRole('button', { name: 'Remove' });

    // Locked variation with 2 renders opens InlineConfirmRow instead of calling onChange.
    await user.click(removeButtons[0]);
    expect(onChange).not.toHaveBeenCalled();
    const lockedGroup = screen.getByRole('group', { name: 'Remove "Locked Fedora"?' });
    expect(lockedGroup).toHaveTextContent('This variation is locked and has 2 rendered images attached.');
    expect(lockedGroup).toHaveFocus();

    // Clicking Remove on another guarded row replaces the first confirmation (only one open at a time).
    await user.click(removeButtons[1]);
    expect(screen.queryByRole('group', { name: 'Remove "Locked Fedora"?' })).toBeNull();
    const renderedGroup = screen.getByRole('group', { name: 'Remove "Rendered Beret"?' });
    expect(renderedGroup).toHaveTextContent('This variation has 1 rendered image attached.');
    expect(renderedGroup).toHaveFocus();

    // Escape closes and returns focus to that row's Remove button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Remove "Rendered Beret"?' })).toBeNull();
    await waitFor(() => expect(removeButtons[1]).toHaveFocus());
    expect(onChange).not.toHaveBeenCalled();

    // Confirming removes the guarded variation.
    await user.click(removeButtons[0]);
    const confirmGroup = screen.getByRole('group', { name: 'Remove "Locked Fedora"?' });
    await user.click(within(confirmGroup).getByRole('button', { name: 'Remove' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith([variations[1], variations[2]]);

    // Unlocked variation with no imageRefs removes immediately.
    await user.click(removeButtons[2]);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith([variations[0], variations[1]]);
  });

  it('clears pending confirmation when entering edit mode or switching categories', async () => {
    const user = userEvent.setup();
    const props = {
      category: 'hats',
      canRemove: true,
      onRemove: vi.fn(),
      onChange: vi.fn(),
      variations: [{ id: 'v1', label: 'Fedora', prompt: 'a felt fedora', locked: true }],
    };
    const { rerender } = render(<CategoryEditor {...props} />);

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByRole('group', { name: 'Remove "Fedora"?' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('group', { name: 'Remove "Fedora"?' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Remove category' }));
    expect(screen.getByRole('group', { name: /Remove category "hats"\?/i })).toBeInTheDocument();

    rerender(<CategoryEditor {...props} category="boots" />);
    expect(screen.queryByRole('group', { name: /Remove category/i })).toBeNull();
  });
});
