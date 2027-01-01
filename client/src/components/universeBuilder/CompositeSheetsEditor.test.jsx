import { StrictMode, useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CompositeSheetsEditor from './CompositeSheetsEditor.jsx';

// The row's thumbnail slot subscribes to its in-flight job through
// useMediaJobProgress (socket + fetch). Stub it so the rows render offline;
// `job` is mutable so a test can drive the completion / failure paths.
let job = { status: 'queued', filename: null, error: null };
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
    return { progress: 0, step: 0, totalSteps: 0, currentImage: null, ...job };
  },
}));

const sheet = (over = {}) => ({ kind: 'reference_sheet', label: 'Costume sheet', prompt: 'A clean sheet.', locked: true, ...over });

beforeEach(() => {
  job = { status: 'queued', filename: null, error: null };
  activeSubscriptions = 0;
  totalSubscriptionMounts = 0;
});

describe('CompositeSheetsEditor', () => {
  it('shows the empty state and count', () => {
    render(<CompositeSheetsEditor sheets={[]} onChange={() => {}} />);
    expect(screen.getByText('No composite boards yet.')).toBeInTheDocument();
  });

  it('renders a board with its kind label', () => {
    render(<CompositeSheetsEditor sheets={[sheet({ kind: 'world_pitch_poster', label: 'Pitch' })]} onChange={() => {}} />);
    expect(screen.getByText('Pitch')).toBeInTheDocument();
    expect(screen.getByText('World pitch poster')).toBeInTheDocument();
  });

  it('removing an unlocked board with no renders calls onChange immediately', async () => {
    const onChange = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ label: 'A', locked: false, imageRefs: [] }), sheet({ label: 'B', locked: false })]}
        onChange={onChange}
      />,
    );
    await userEvent.click(screen.getAllByTitle('Remove')[0]);
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ label: 'B' })]);
  });

  it('guards locked and rendered board removal with InlineConfirmRow in EntryCard footer', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const boards = [
      sheet({ label: 'Locked Board', locked: true, imageRefs: ['board-1.png'] }),
      sheet({ label: 'Rendered Board', locked: false, imageRefs: ['a.png', 'b.png'] }),
    ];
    render(<CompositeSheetsEditor sheets={boards} onChange={onChange} />);

    const removeButtons = screen.getAllByTitle('Remove');
    await user.click(removeButtons[0]);
    expect(onChange).not.toHaveBeenCalled();

    const lockedGroup = screen.getByRole('group', { name: 'Remove "Locked Board"?' });
    expect(lockedGroup).toHaveTextContent('This board is locked and has 1 rendered image attached.');
    expect(lockedGroup).toHaveFocus();

    // Clicking Cancel closes prompt and restores focus to Remove button without deleting.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Remove "Locked Board"?' })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(removeButtons[0]).toHaveFocus());

    // Rendered unlocked board also requires confirmation; Escape dismisses and returns focus.
    await user.click(removeButtons[1]);
    const renderedGroup = screen.getByRole('group', { name: 'Remove "Rendered Board"?' });
    expect(renderedGroup).toHaveTextContent('This board has 2 rendered images attached.');
    expect(renderedGroup).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Remove "Rendered Board"?' })).toBeNull();
    await waitFor(() => expect(removeButtons[1]).toHaveFocus());

    // Starting edit mode clears any open confirmation.
    await user.click(removeButtons[0]);
    expect(screen.getByRole('group', { name: 'Remove "Locked Board"?' })).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    expect(screen.queryByRole('group', { name: 'Remove "Locked Board"?' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Confirming removes the guarded board.
    await user.click(screen.getAllByTitle('Remove')[0]);
    const confirmGroup = screen.getByRole('group', { name: 'Remove "Locked Board"?' });
    await user.click(within(confirmGroup).getByRole('button', { name: 'Remove' }));
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ label: 'Rendered Board' })]);
  });

  it('toggling a board lock flips its locked flag', async () => {
    const onChange = vi.fn();
    render(<CompositeSheetsEditor sheets={[sheet({ locked: true })]} onChange={onChange} />);
    await userEvent.click(screen.getByTitle('Locked — AI expand will preserve this board'));
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ locked: false })]);
  });

  it('render button only appears when onRender is provided and gates on canRender', async () => {
    const onRender = vi.fn();
    const s = sheet();
    render(<CompositeSheetsEditor sheets={[s]} onChange={() => {}} onRender={onRender} canRender />);
    await userEvent.click(screen.getByTitle('Render this board'));
    expect(onRender).toHaveBeenCalledWith(s);
  });

  it('shows a thumbnail for a board that has rendered images', () => {
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ label: 'Pitch', imageRefs: ['old.png', 'newest.png'] })]}
        onChange={() => {}}
      />,
    );
    const img = screen.getByAltText('Pitch render');
    expect(img).toHaveAttribute('src', '/data/image-thumbnails/newest.webp');
  });

  it('clicking a rendered thumbnail opens the preview with the visible filename', async () => {
    const onPreview = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ label: 'Pitch', imageRefs: ['newest.png'] })]}
        onChange={() => {}}
        onPreview={onPreview}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /preview pitch render/i }));
    expect(onPreview).toHaveBeenCalledWith('newest.png');
  });

  it('a board with no renders offers the empty-state render affordance', async () => {
    const onRender = vi.fn();
    const s = sheet();
    render(<CompositeSheetsEditor sheets={[s]} onChange={() => {}} onRender={onRender} canRender />);
    await userEvent.click(screen.getByRole('button', { name: /render image for this item/i }));
    expect(onRender).toHaveBeenCalledWith(s);
  });

  it('settles with the rendered filename when the row\'s in-flight job completes', async () => {
    job = { status: 'completed', filename: 'fresh.png', error: null };
    const onJobSettled = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ id: 'sheet-1' })]}
        onChange={() => {}}
        pendingByEntryId={{ 'sheet-1': 'job-9' }}
        onJobSettled={onJobSettled}
      />,
    );
    await waitFor(() => expect(onJobSettled).toHaveBeenCalledWith('sheet-1', 'fresh.png', 'job-9'));
  });

  // MediaJobThumb fires its onFilename effect on [effectiveFilename, onFilename],
  // so an unstable callback identity would re-settle the same job on every parent
  // re-render — each one a full gallery refetch. Re-rendering with untouched props
  // must not produce a second settle.
  it('settles a completed job once, not once per parent re-render', async () => {
    job = { status: 'completed', filename: 'fresh.png', error: null };
    const onJobSettled = vi.fn();
    const props = {
      sheets: [sheet({ id: 'sheet-1' })],
      onChange: () => {},
      pendingByEntryId: { 'sheet-1': 'job-9' },
      onJobSettled,
    };
    const { rerender } = render(<CompositeSheetsEditor {...props} />);
    await waitFor(() => expect(onJobSettled).toHaveBeenCalled());
    rerender(<CompositeSheetsEditor {...props} />);
    rerender(<CompositeSheetsEditor {...props} />);
    expect(onJobSettled).toHaveBeenCalledTimes(1);
  });

  it('settles with a null filename on a terminal failure so the parent still clears the pending entry', async () => {
    job = { status: 'failed', filename: null, error: 'boom' };
    const onJobSettled = vi.fn();
    const onJobFailed = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ id: 'sheet-1' })]}
        onChange={() => {}}
        pendingByEntryId={{ 'sheet-1': 'job-9' }}
        onJobSettled={onJobSettled}
        onJobFailed={onJobFailed}
      />,
    );
    await waitFor(() => expect(onJobSettled).toHaveBeenCalledWith('sheet-1', null, 'job-9'));
    // Reported separately so the parent can toast a failure without having to
    // tell one apart from a user-initiated cancel.
    expect(onJobFailed).toHaveBeenCalledWith('sheet-1', 'failed');
  });

  it('does not report a failure when the job merely completes', async () => {
    job = { status: 'completed', filename: 'fresh.png', error: null };
    const onJobFailed = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ id: 'sheet-1' })]}
        onChange={() => {}}
        pendingByEntryId={{ 'sheet-1': 'job-9' }}
        onJobSettled={vi.fn()}
        onJobFailed={onJobFailed}
      />,
    );
    await waitFor(() => expect(screen.getByText('Costume sheet')).toBeInTheDocument());
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it('disables inline Edit Save when label or prompt is cleared', async () => {
    const user = userEvent.setup();
    render(<CompositeSheetsEditor sheets={[sheet()]} onChange={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Edit' }));

    const labelInput = screen.getByLabelText('Board label');
    const promptInput = screen.getByLabelText('Sheet prompt');
    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn).toBeEnabled();

    await user.clear(labelInput);
    expect(saveBtn).toBeDisabled();

    await user.type(labelInput, 'Updated sheet');
    expect(saveBtn).toBeEnabled();

    await user.clear(promptInput);
    expect(saveBtn).toBeDisabled();
  });

  it('settles completion while edit mode is open and keeps a single subscription across display/edit toggles', async () => {
    const user = userEvent.setup();
    const onJobSettled = vi.fn();
    const onJobFailed = vi.fn();
    const onRender = vi.fn();
    const onPreview = vi.fn();
    const baseProps = {
      sheets: [sheet({ id: 'sheet-1' })],
      onChange: () => {},
      canRender: true,
      onRender,
      onPreview,
      pendingByEntryId: { 'sheet-1': 'job-edit-ok' },
      onJobSettled,
      onJobFailed,
    };

    const { rerender } = render(<CompositeSheetsEditor {...baseProps} />);
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Board label')).toBeInTheDocument();
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);
    expect(screen.queryByRole('button', { name: /render image for this item/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();

    job = { status: 'completed', filename: 'board-edited.png', error: null };
    rerender(<CompositeSheetsEditor {...baseProps} />);
    await waitFor(() =>
      expect(onJobSettled).toHaveBeenCalledWith('sheet-1', 'board-edited.png', 'job-edit-ok'),
    );
    expect(onJobSettled).toHaveBeenCalledTimes(1);
    expect(onJobFailed).not.toHaveBeenCalled();

    // Clearing the pending job while still editing returns to actionless edit mode.
    rerender(<CompositeSheetsEditor {...baseProps} pendingByEntryId={{}} />);
    expect(activeSubscriptions).toBe(0);
    expect(screen.getByLabelText('Board label')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /render image for this item/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
    expect(onRender).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('settles failure callbacks while edit mode is open without unmounting the job watcher', async () => {
    const user = userEvent.setup();
    const onJobSettled = vi.fn();
    const onJobFailed = vi.fn();
    const baseProps = {
      sheets: [sheet({ id: 'sheet-1' })],
      onChange: () => {},
      pendingByEntryId: { 'sheet-1': 'job-edit-fail' },
      onJobSettled,
      onJobFailed,
    };

    const { rerender } = render(<CompositeSheetsEditor {...baseProps} />);
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Board label')).toBeInTheDocument();
    expect(activeSubscriptions).toBe(1);
    expect(totalSubscriptionMounts).toBe(1);

    job = { status: 'failed', filename: null, error: 'worker crashed' };
    rerender(<CompositeSheetsEditor {...baseProps} />);
    await waitFor(() =>
      expect(onJobSettled).toHaveBeenCalledWith('sheet-1', null, 'job-edit-fail'),
    );
    expect(onJobFailed).toHaveBeenCalledWith('sheet-1', 'failed');
    expect(onJobSettled).toHaveBeenCalledTimes(1);
    expect(onJobFailed).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onJobSettled).toHaveBeenCalledTimes(1);
    expect(onJobFailed).toHaveBeenCalledTimes(1);
  });

  it('fences terminal settlement to once per job across fresh inline callbacks and StrictMode replays', async () => {
    const settledCalls = [];
    const failedCalls = [];
    const baseProps = {
      sheets: [sheet({ id: 'sheet-1' })],
      onChange: () => {},
    };

    job = { status: 'completed', filename: 'strict-board.png', error: null };
    const { rerender, unmount } = render(
      <StrictMode>
        <CompositeSheetsEditor
          {...baseProps}
          pendingByEntryId={{ 'sheet-1': 'job-strict-ok' }}
          onJobSettled={(...args) => settledCalls.push(args)}
          onJobFailed={(...args) => failedCalls.push(args)}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(settledCalls).toHaveLength(1));
    expect(settledCalls[0]).toEqual(['sheet-1', 'strict-board.png', 'job-strict-ok']);

    rerender(
      <StrictMode>
        <CompositeSheetsEditor
          {...baseProps}
          pendingByEntryId={{ 'sheet-1': 'job-strict-ok' }}
          onJobSettled={(...args) => settledCalls.push(args)}
          onJobFailed={(...args) => failedCalls.push(args)}
        />
      </StrictMode>,
    );
    expect(settledCalls).toHaveLength(1);
    expect(failedCalls).toHaveLength(0);
    unmount();

    job = { status: 'failed', filename: null, error: 'boom' };
    render(
      <StrictMode>
        <CompositeSheetsEditor
          {...baseProps}
          pendingByEntryId={{ 'sheet-1': 'job-strict-fail' }}
          onJobSettled={(...args) => settledCalls.push(args)}
          onJobFailed={(...args) => failedCalls.push(args)}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(failedCalls).toHaveLength(1));
    expect(settledCalls).toHaveLength(2);
    expect(settledCalls[1]).toEqual(['sheet-1', null, 'job-strict-fail']);
    expect(failedCalls[0]).toEqual(['sheet-1', 'failed']);
  });

  it('omits idle render and preview buttons in edit mode when no render job is in flight', async () => {
    const user = userEvent.setup();
    const onRender = vi.fn();
    const onPreview = vi.fn();
    render(
      <CompositeSheetsEditor
        sheets={[sheet({ id: 'sheet-1', label: 'Pitch', imageRefs: ['newest.png'] })]}
        onChange={() => {}}
        canRender
        onRender={onRender}
        onPreview={onPreview}
      />,
    );

    expect(screen.getByRole('button', { name: /preview pitch render/i })).toBeInTheDocument();
    expect(screen.getByTitle('Render this board')).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /render image for this item/i })).toBeNull();
    expect(screen.queryByTitle('Render this board')).toBeNull();
    expect(onRender).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('preserves stable row identity across sibling removals and label edits', async () => {
    const user = userEvent.setup();
    function StatefulSheets() {
      const [items, setItems] = useState([
        sheet({ id: 's1', label: 'Alpha', prompt: 'alpha prompt' }),
        sheet({ id: 's2', label: 'Beta', prompt: 'beta prompt' }),
      ]);
      return <CompositeSheetsEditor sheets={items} onChange={setItems} />;
    }

    render(<StatefulSheets />);
    const betaRow = screen.getByText('Beta').closest('li');
    expect(betaRow).not.toBeNull();

    // Open edit mode on Beta, then remove Alpha above it.
    await user.click(screen.getAllByRole('button', { name: 'Edit' })[1]);
    const labelInput = screen.getByLabelText('Board label');
    expect(labelInput).toHaveValue('Beta');
    await user.clear(labelInput);
    await user.type(labelInput, 'Beta Revised');

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    const confirmGroup = screen.getByRole('group', { name: 'Remove "Alpha"?' });
    await user.click(within(confirmGroup).getByRole('button', { name: 'Remove' }));
    // Beta stays open in edit mode on the exact same DOM row.
    expect(screen.getByLabelText('Board label')).toHaveValue('Beta Revised');
    expect(screen.getByLabelText('Board label').closest('li')).toBe(betaRow);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Beta Revised')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.getByText('Beta Revised').closest('li')).toBe(betaRow);
  });
});
