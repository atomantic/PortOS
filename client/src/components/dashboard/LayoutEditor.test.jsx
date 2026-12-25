import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../ui/Toast');

import LayoutEditor from './LayoutEditor.jsx';
import { MemoryRouter } from '../../lib/router/index.js';

// Registered widget ids so the editor renders real labels rather than the
// "(unknown — skipped)" fallback.
const WIDGET_IDS = ['quick-task', 'apps', 'backup'];

const LAYOUT = {
  id: 'demo',
  name: 'Demo',
  widgets: WIDGET_IDS,
  grid: [
    { id: 'quick-task', x: 0, y: 0, w: 6, h: 5 },
    { id: 'apps', x: 6, y: 0, w: 6, h: 5 },
    { id: 'backup', x: 0, y: 5, w: 12, h: 5 },
  ],
};

async function renderEditor(layout = LAYOUT, layouts = [layout]) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onDuplicate = vi.fn().mockResolvedValue(undefined);
  const onDelete = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  render(
    <MemoryRouter><LayoutEditor
      layouts={layouts}
      activeLayoutId={layout.id}
      limits={null}
      onClose={onClose}
      onSave={onSave}
      onDelete={onDelete}
      onDuplicate={onDuplicate}
    /></MemoryRouter>
  );
  await act(async () => {});
  return { onSave, onDuplicate, onDelete, onClose };
}

// Queries go through text/label rather than `getByRole(…, { name })`: the
// editor renders a button per registered widget, and computing an accessible
// name for every one of them on each query costs seconds under load.
// The widget rows are the only <li>s once a layout has widgets.
const widgetRows = () => [...document.querySelectorAll('li')];
const clickButton = (label) => fireEvent.click(screen.getByText(label).closest('button'));
const moveUp = (idx) => fireEvent.click(within(widgetRows()[idx]).getByLabelText(/^Move up /));
const moveDown = (idx) => fireEvent.click(within(widgetRows()[idx]).getByLabelText(/^Move down /));
// Two settles: one to run the click's own async handler, one to let the
// post-save state updates it schedules land inside act as well.
const settle = async (fire) => {
  await act(async () => { fire(); });
  await act(async () => {});
};
const save = () => settle(() => clickButton('Save'));

describe('LayoutEditor reorder signal', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('marks the layout being edited and identifies widgets in row actions', async () => {
    const other = { id: 'other', name: 'Other', widgets: [], grid: [] };
    await renderEditor(LAYOUT, [LAYOUT, other]);

    const demo = screen.getByText('Demo').closest('button');
    const otherButton = screen.getByText('Other').closest('button');
    expect(demo).toHaveAttribute('aria-current', 'true');
    expect(otherButton).not.toHaveAttribute('aria-current');
    expect(screen.getByLabelText('Move up Quick Task')).toBeDisabled();
    expect(screen.getByLabelText('Move down Quick Task')).toBeEnabled();
    expect(screen.getByLabelText('Remove Quick Task')).toBeEnabled();

    fireEvent.click(otherButton);
    expect(otherButton).toHaveAttribute('aria-current', 'true');
    expect(demo).not.toHaveAttribute('aria-current');
  });

  it('moves a widget up in the list and flags the save as a reorder', async () => {
    const { onSave } = await renderEditor();
    moveUp(1);

    expect(widgetRows().map((li) => li.textContent)).toEqual([
      'Apps Grid', 'Quick Task', 'Backup',
    ]);

    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      id: 'demo',
      widgets: ['apps', 'quick-task', 'backup'],
      reordered: true,
    }));
  });

  it('flags a Move down the same way', async () => {
    const { onSave } = await renderEditor();
    moveDown(0);
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: ['apps', 'quick-task', 'backup'],
      reordered: true,
    }));
  });

  // The whole point of the explicit signal: an unrelated save must leave the
  // stored grid coordinates alone (#4132).
  it('does not flag a rename as a reorder', async () => {
    const { onSave } = await renderEditor();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Renamed',
      widgets: WIDGET_IDS,
      reordered: false,
    }));
  });

  it('does not flag a widget toggle as a reorder', async () => {
    const { onSave } = await renderEditor();
    fireEvent.click(within(widgetRows()[1]).getByLabelText('Remove Apps Grid'));
    clickButton('Estimated Time Remaining');
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: ['quick-task', 'backup', 'death-clock'],
      reordered: false,
    }));
  });

  // `add` appends, so a widget added and then moved up IS a reorder — the grid
  // would otherwise auto-place it at the bottom, ignoring where it was put.
  it('flags a widget that was added and then moved up', async () => {
    const { onSave } = await renderEditor();
    clickButton('Estimated Time Remaining');
    moveUp(3);
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: ['quick-task', 'apps', 'death-clock', 'backup'],
      reordered: true,
    }));
  });

  it('flags a swap between two widgets added in the same session', async () => {
    const { onSave } = await renderEditor();
    clickButton('Estimated Time Remaining');
    clickButton('Actions');
    moveUp(4);
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: [...WIDGET_IDS, 'actions', 'death-clock'],
      reordered: true,
    }));
  });

  // A layout with nothing stored has no order to compare against — the
  // baseline has to come from the order the widgets were added in.
  it('flags a reorder in a layout that started empty', async () => {
    const { onSave } = await renderEditor({ id: 'blank', name: 'Blank', widgets: [], grid: [] });
    clickButton('Estimated Time Remaining');
    clickButton('Actions');
    moveUp(1);
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: ['actions', 'death-clock'],
      reordered: true,
    }));
  });

  it('hides legacy review-hub alias from Add widget while preserving it in existing layouts', async () => {
    await renderEditor({ id: 'blank', name: 'Blank', widgets: [], grid: [] });
    expect(screen.getAllByText('Actions')).toHaveLength(1);
    expect(screen.queryByText('Review Hub')).not.toBeInTheDocument();

    const savedWithAlias = { id: 'legacy', name: 'Legacy', widgets: ['review-hub'], grid: [] };
    await renderEditor(savedWithAlias);
    expect(screen.getByText('Review Hub')).toBeInTheDocument();
    expect(screen.queryByText('(unknown — skipped)')).not.toBeInTheDocument();
  });

  it('nets out a move up followed by a move back down', async () => {
    const { onSave } = await renderEditor();
    moveUp(1);
    moveDown(0);
    await save();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      widgets: WIDGET_IDS,
      reordered: false,
    }));
  });

  it('carries the reorder signal through "Save as new…"', async () => {
    const { onDuplicate } = await renderEditor();
    moveUp(2);
    clickButton(/^Save as new/);
    await settle(() => clickButton('Create'));
    expect(onDuplicate).toHaveBeenCalledWith(expect.objectContaining({
      widgets: ['quick-task', 'backup', 'apps'],
      reordered: true,
    }));
  });
});

it.each([
  ['Save', 'onSave'],
  ['Create', 'onDuplicate'],
  ['Delete', 'onDelete'],
])('serializes rapid %s submissions and unlocks after failure', async (label, action) => {
  const calls = await renderEditor();
  const write = Promise.withResolvers();
  calls[action].mockReturnValueOnce(write.promise);

  if (label === 'Save') fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
  if (label === 'Delete') clickButton('Delete');
  if (label === 'Create') {
    clickButton(/^Save as new/);
    const input = screen.getByLabelText('Name for new layout');
    for (const key of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(input, { key: 'Enter', ...key });
    }
    expect(calls[action]).not.toHaveBeenCalled();
  }

  const button = screen.getByText(label).closest('button');
  act(() => {
    if (label === 'Create') fireEvent.keyDown(screen.getByLabelText('Name for new layout'), { key: 'Enter' });
    else fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(button).toBeDisabled();
  expect(screen.getByLabelText('Name')).toBeDisabled();
  expect(calls[action]).toHaveBeenCalledTimes(1);

  await act(async () => write.reject(new Error('Offline')));
  expect(button).toBeEnabled();
  await settle(() => fireEvent.click(button));
  expect(calls[action]).toHaveBeenCalledTimes(2);
});

describe('LayoutEditor unsaved-changes close guard', () => {
  const closeBy = {
    '× button': () => fireEvent.click(screen.getByLabelText('Close')),
    Escape: () => fireEvent.keyDown(window, { key: 'Escape' }),
  };

  it.each(Object.keys(closeBy))('closes a clean draft immediately via %s', async (how) => {
    const { onClose } = await renderEditor();
    closeBy[how]();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(Object.keys(closeBy))('asks before %s discards edits, and Keep editing stays open', async (how) => {
    const { onClose } = await renderEditor();
    moveUp(1);
    closeBy[how]();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/Discard unsaved changes to/)).toBeInTheDocument();
    clickButton('Keep editing');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText(/Discard unsaved changes to/)).not.toBeInTheDocument();
  });

  it('closes after the discard is confirmed', async () => {
    const { onClose } = await renderEditor();
    moveUp(1);
    fireEvent.click(screen.getByLabelText('Close'));
    clickButton('Discard');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape on the confirm only dismisses the confirm', async () => {
    const { onClose } = await renderEditor();
    moveUp(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText(/Discard unsaved changes to/)).not.toBeInTheDocument();
  });
});

describe('LayoutEditor hidden-domain indicators', () => {
  it('labels layouts and widgets whose sidebar domain is currently hidden', async () => {
    const studio = { id: 'studio', name: 'Studio', builtIn: true, widgets: ['creative-in-progress', 'open-threads', 'actions'], grid: [] };
    const focus = { id: 'focus', name: 'Focus', builtIn: true, widgets: ['quick-task', 'cos'], grid: [] };
    const domains = [
      { id: 'create', label: 'Create', enabled: true },
      { id: 'brain', label: 'Brain', enabled: false },
      { id: 'cos', label: 'Chief of Staff', enabled: false },
    ];
    render(
      <MemoryRouter>
        <LayoutEditor
          layouts={[studio, focus]}
          activeLayoutId="studio"
          limits={null}
          domains={domains}
          isDomainEnabled={(id) => id === 'create'}
          onClose={vi.fn()}
          onSave={vi.fn()}
          onDelete={vi.fn()}
          onDuplicate={vi.fn()}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(screen.getByText('1 hidden')).toBeInTheDocument();
    expect(screen.getByText('All hidden')).toBeInTheDocument();
    expect(screen.getAllByText('(Brain hidden)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('(Chief of Staff hidden)').length).toBeGreaterThan(0);
  });
});
