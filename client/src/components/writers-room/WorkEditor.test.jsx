import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

// Header layout contract for #3568: on a ~375px phone the WorkEditor header
// used to wrap into 4-5 rows and push the prose textarea below the fold. The
// fix moves the status select and view-mode toggle into a full-width sub-bar
// that `sm:contents` dissolves back into the single header row on desktop —
// so DOM order stays the desktop order and only the phone layout changes.
// jsdom doesn't apply Tailwind, so these assert the class contract that drives
// the layout plus the behaviour that must survive the regroup.

// Ratings stay unloaded (a pending read) unless a test sets them.
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  listMediaAnnotations: vi.fn(() => new Promise(() => {})),
}));
vi.mock('./StoryboardPanel', () => ({
  default: function StoryboardPanelStub({ tab }) { return <div data-testid="storyboard-panel" data-tab={tab} />; },
  STORYBOARD_TAB: {
    CHARACTERS: 'characters', WORLD: 'world', OBJECTS: 'objects',
    SCENES: 'scenes', BOARDS: 'boards', CONFIG: 'config',
  },
  STORYBOARD_TAB_VALUES: ['characters', 'world', 'objects', 'scenes', 'boards', 'config'],
}));

// The storyboard panel's record strip reads the open Brain threads; this suite has no thread records.
vi.mock('../../services/apiBrainThreads.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listThreads: vi.fn(async () => ({ threads: [] })),
}));

// Socket.IO auto-connects on import (useImageGenQueue / LiveRenderPanel).
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false },
}));

vi.mock('../../services/apiWritersRoom', async (importOriginal) => ({
  ...(await importOriginal()),
  listWritersRoomFolders: vi.fn(async () => []),
  listWritersRoomWorks: vi.fn(async () => []),
  getWritersRoomWork: vi.fn(),
  saveWritersRoomDraft: vi.fn(),
  updateWritersRoomWork: vi.fn(),
  setWritersRoomActiveDraft: vi.fn(),
  snapshotWritersRoomDraft: vi.fn(),
  listWritersRoomExercises: vi.fn(async () => []),
  promoteWritersRoomExercise: vi.fn(),
  promoteWritersRoomWorkToPipeline: vi.fn(),
  runWritersRoomAnalysis: vi.fn(),
  listWritersRoomCharacters: vi.fn(async () => []),
  listWritersRoomPlaces: vi.fn(async () => []),
  listWritersRoomObjects: vi.fn(async () => []),
}));

vi.mock('./PolishPanel', () => ({
  default: function PolishPanelStub({ onBodyChanged }) {
    return <button onClick={() => onBodyChanged?.()}>Stub polish refresh</button>;
  },
}));
vi.mock('../CatalogCastPanel', () => ({ default: () => <div>Catalog cast controls</div> }));
vi.mock('../threads/DevelopedFromLinks.jsx', () => ({ default: () => null }));
vi.mock('./LibraryPane', () => ({ default: () => <div>Library controls</div> }));

import socket from '../../services/socket';
import WorkEditor from './WorkEditor';
import { Toaster } from '../ui/Toast';
import WritersRoom from '../../pages/WritersRoom';
import { listWritersRoomWorks, getWritersRoomWork, runWritersRoomAnalysis, saveWritersRoomDraft, updateWritersRoomWork, setWritersRoomActiveDraft, snapshotWritersRoomDraft, listWritersRoomExercises, promoteWritersRoomExercise, promoteWritersRoomWorkToPipeline } from '../../services/apiWritersRoom';

const work = {
  id: 'wr-work-1',
  title: 'Example Work',
  status: 'drafting',
  kind: 'novel',
  activeDraftBody: 'The hero wakes.',
  activeDraftVersionId: 'wr-draft-1',
  drafts: [{ id: 'wr-draft-1', label: 'v1', wordCount: 3 }],
};

// A router object, so a test can navigate from outside the tree the way a
// sidebar link does and WorkEditor's `useBlocker` guard sees it (#3995).
const editorRouter = (initialEntry = '/writers-room') => createMemoryRouter([
  { path: '/writers-room', element: <WorkEditor work={work} onChange={() => {}} /> },
  { path: '/dashboard', element: <div>dashboard</div> },
], { initialEntries: [initialEntry] });

async function renderEditor(initialEntry) {
  const router = editorRouter(initialEntry);
  const view = render(<RouterProvider router={router} />);
  await act(async () => {});
  return { ...view, router };
}

function headerControls() {
  const title = screen.getByLabelText('Work title');
  return {
    header: title.parentElement,
    title,
    status: screen.getByLabelText('Status'),
    viewGroup: screen.getByRole('group', { name: 'View mode' }),
    save: screen.getByRole('button', { name: /^Sav/ }),
    snapshot: screen.getByRole('button', { name: 'Snapshot' }),
    // The `relative` wrapper that positions the dropdown, not the button.
    menu: screen.getByLabelText('Work menu').parentElement,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

it('opens the storyboard Boards from a Film setup link even when a different sidebar tab was remembered', async () => {
  const previous = localStorage.getItem('wr.sidebarTab');
  try {
    localStorage.setItem('wr.sidebarTab', 'characters');
    await renderEditor('/writers-room?storyboard=boards');
    expect(screen.getByTestId('storyboard-panel')).toHaveAttribute('data-tab', 'boards');
    expect(screen.getByRole('tab', { name: 'Storyboard' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Writing' })).toHaveAttribute('aria-selected', 'false');
  } finally {
    if (previous === null) localStorage.removeItem('wr.sidebarTab'); else localStorage.setItem('wr.sidebarTab', previous);
  }
});

describe('WorkEditor header layout (#3568)', () => {
  it('gives the secondary controls their own row under sm and none of their own on desktop', async () => {
    await renderEditor();
    const { status, viewGroup } = headerControls();
    const secondary = screen.getByTestId('work-header-secondary');

    // Its own full-width row, ordered after the primary actions, under `sm`…
    expect(secondary.className).toContain('w-full');
    expect(secondary.className).toContain('order-last');
    // …dissolved into the header row at `sm+`.
    expect(secondary.className).toContain('sm:contents');
    for (const el of [status, viewGroup]) {
      expect(secondary.contains(el)).toBe(true);
    }
  });

  it('leaves title, Save, Snapshot and the Work menu on the first mobile row', async () => {
    await renderEditor();
    const { header, title, save, snapshot, menu } = headerControls();
    const secondary = screen.getByTestId('work-header-secondary');

    expect([...header.children]).toEqual([title, secondary, save, snapshot, menu]);
    // Let a long title yield to the fixed-width Save control on narrow phones.
    expect(title).toHaveClass('min-w-0', 'w-0');
    expect(save).toHaveClass('w-24', 'shrink-0');
    // Only the sub-bar is re-ordered; anything else carrying an `order-*` class
    // would either break the row split or desync tab order from the layout.
    for (const el of [title, save, snapshot, menu]) {
      expect(el.className).not.toMatch(/(?:^|\s)(?:sm:)?order-/);
    }
  });

  it('keeps DOM order equal to the desktop left-to-right order', async () => {
    await renderEditor();
    const { title, status, viewGroup, save, snapshot, menu } = headerControls();

    // title · status · view mode · Save · Snapshot · menu — the pre-#3568
    // desktop sequence, and (because nothing sets `order` on desktop) the tab
    // order a keyboard user gets.
    const sequence = [title, status, viewGroup, save, snapshot, menu];
    for (let i = 0; i < sequence.length - 1; i += 1) {
      const relation = sequence[i].compareDocumentPosition(sequence[i + 1]);
      expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('renders every control exactly once — nothing is duplicated per breakpoint', async () => {
    await renderEditor();
    expect(screen.getAllByLabelText('Status')).toHaveLength(1);
    expect(screen.getAllByLabelText('Work menu')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Snapshot' })).toHaveLength(1);
    expect(screen.getAllByRole('group', { name: 'View mode' })).toHaveLength(1);
  });

  it('keeps buttons named when their labels collapse to icons under sm', async () => {
    await renderEditor();
    const { viewGroup, snapshot } = headerControls();

    for (const name of ['Edit', 'Read', 'Review']) {
      const button = within(viewGroup).getByRole('button', { name });
      expect(button).toHaveAttribute('aria-label', name);
      expect(within(button).getByText(name).className).toContain('hidden sm:inline');
    }
    expect(snapshot).toHaveAttribute('aria-label', 'Snapshot');
    expect(within(snapshot).getByText('Snapshot').className).toContain('hidden sm:inline');
  });

  it('exposes the storyboard resizer as a bounded separator', async () => {
    class ResizeObserverStub {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback(); }
      disconnect() {}
    }
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1000 });
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);

    try {
      await renderEditor();
      const separator = screen.getByRole('separator', { name: 'Resize storyboard sidebar' });

      expect(separator).toHaveAttribute('aria-orientation', 'vertical');
      expect(separator).toHaveAttribute('aria-valuemax', '600');
      expect(Number(separator.getAttribute('aria-valuemin'))).toBeLessThanOrEqual(Number(separator.getAttribute('aria-valuenow')));
      expect(Number(separator.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(Number(separator.getAttribute('aria-valuemax')));
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('closes the Work menu on Escape and focuses its trigger', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const menuButton = screen.getByLabelText('Work menu');
    await user.click(menuButton);
    screen.getByRole('button', { name: 'Versions' }).focus();

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('button', { name: 'Versions' })).toBeNull();
    expect(menuButton).toHaveFocus();
  });

  it('gives the header controls a 44px touch target on mobile', async () => {
    await renderEditor();
    const { title, status, save, snapshot } = headerControls();
    const menuButton = screen.getByLabelText('Work menu');

    for (const el of [title, status, save, snapshot, menuButton]) {
      expect(el.className).toContain('min-h-[44px]');
      expect(el.className).toContain('sm:min-h-0');
    }
  });

  it('still switches view mode from the regrouped toggle', async () => {
    const { container } = await renderEditor();
    const { viewGroup } = headerControls();
    expect(container.querySelector('textarea')).toBeTruthy();

    await act(async () => {
      fireEvent.click(within(viewGroup).getByRole('button', { name: 'Read' }));
    });

    expect(within(viewGroup).getByRole('button', { name: 'Read' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(viewGroup).getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'false');
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('WorkEditor unsaved-changes route guard (#3995)', () => {
  const CONFIRM = 'Discard your unsaved changes to this work?';
  const typeUnsaved = async (container, next) => {
    const area = container.querySelector('textarea');
    await act(async () => { fireEvent.change(area, { target: { value: next } }); });
  };

  it('blocks an in-app navigation while the draft is dirty', async () => {
    const { container, router } = await renderEditor();
    await typeUnsaved(container, 'The hero wakes, then hesitates.');

    await act(async () => { await router.navigate('/dashboard'); });
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    expect(screen.queryByText('dashboard')).not.toBeInTheDocument();
  });

  it('discards the draft and runs the parked navigation', async () => {
    const { container, router } = await renderEditor();
    await typeUnsaved(container, 'The hero wakes, then hesitates.');
    await act(async () => { await router.navigate('/dashboard'); });

    await act(async () => { fireEvent.click(screen.getByText('Discard')); });
    expect(screen.getByText('dashboard')).toBeInTheDocument();
  });

  it('keeps the editor and the draft on cancel', async () => {
    const { container, router } = await renderEditor();
    await typeUnsaved(container, 'The hero wakes, then hesitates.');
    await act(async () => { await router.navigate('/dashboard'); });

    await act(async () => { fireEvent.click(screen.getByText('Keep editing')); });
    expect(screen.queryByText(CONFIRM)).not.toBeInTheDocument();
    expect(container.querySelector('textarea').value).toBe('The hero wakes, then hesitates.');
    expect(screen.queryByText('dashboard')).not.toBeInTheDocument();
  });

  it('lets a navigation through while the draft is clean', async () => {
    const { router } = await renderEditor();
    await act(async () => { await router.navigate('/dashboard'); });
    expect(screen.getByText('dashboard')).toBeInTheDocument();
  });
});

// A sibling panel (the sprint "Add to draft" action, #5300) saves a new body
// server-side and pushes the result back down as `work.activeDraftBody`. The
// body-sync effect has to adopt that on a clean editor without clobbering
// whatever the writer has half-typed on a dirty one.
describe('WorkEditor server-pushed draft body (#5300)', () => {
  const renderWith = async (initial) => {
    const router = createMemoryRouter([
      { path: '/writers-room', element: <WorkEditor work={initial} onChange={() => {}} /> },
    ], { initialEntries: ['/writers-room'] });
    const view = render(<RouterProvider router={router} />);
    await act(async () => {});
    return view;
  };

  const rerenderWith = async (rerender, next) => {
    const router = createMemoryRouter([
      { path: '/writers-room', element: <WorkEditor work={next} onChange={() => {}} /> },
    ], { initialEntries: ['/writers-room'] });
    await act(async () => { rerender(<RouterProvider router={router} />); });
  };

  it('adopts a new activeDraftBody while the editor is clean', async () => {
    const { container, rerender } = await renderWith(work);
    expect(container.querySelector('textarea').value).toBe('The hero wakes.');

    await rerenderWith(rerender, { ...work, activeDraftBody: 'The hero wakes.\n\nThen he runs.\n' });
    expect(container.querySelector('textarea').value).toBe('The hero wakes.\n\nThen he runs.\n');
  });

  it('keeps the unsaved buffer when the editor is dirty', async () => {
    const { container, rerender } = await renderWith(work);
    const area = container.querySelector('textarea');
    await act(async () => { fireEvent.change(area, { target: { value: 'The hero waits.' } }); });

    await rerenderWith(rerender, { ...work, activeDraftBody: 'The hero wakes.\n\nThen he runs.\n' });
    expect(container.querySelector('textarea').value).toBe('The hero waits.');
  });
});


describe('Writers Room focused writing', () => {
  it('preserves edits through header collapse and shows accurate save states during continued typing and retry', async () => {
    getWritersRoomWork.mockResolvedValue(work);
    const router = createMemoryRouter([
      { path: '/writers-room/works/:workId', element: <WritersRoom /> },
    ], { initialEntries: ['/writers-room/works/wr-work-1'] });
    const { container } = render(<RouterProvider router={router} />);
    await act(async () => {});
    const area = container.querySelector('textarea');
    await act(async () => { fireEvent.change(area, { target: { value: 'First edit.' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Collapse writing header' })); });
    expect(screen.getByRole('button', { name: 'Expand writing header' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Catalog cast controls').parentElement).toHaveClass('hidden');
    expect(screen.queryByText('Library controls')).not.toBeInTheDocument();
    expect(screen.getByTestId('work-header-secondary')).toHaveClass('hidden');
    expect(container.querySelector('textarea')).toBe(area);
    expect(area.value).toBe('First edit.');

    let finishSave;
    saveWritersRoomDraft.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-busy', 'true');
    await act(async () => { fireEvent.change(area, { target: { value: 'Second edit.' } }); });
    await act(async () => { finishSave({ ...work, activeDraftBody: 'First edit.' }); });
    expect(area.value).toBe('Second edit.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    saveWritersRoomDraft.mockRejectedValueOnce(new Error('Example failure'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(area.value).toBe('Second edit.');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: 'Second edit.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith(work.id, 'Second edit.', { silent: true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Expand writing header' })); });
    expect(screen.getByText('Catalog cast controls').parentElement).not.toHaveClass('hidden');
    expect(screen.getByTestId('work-header-secondary')).not.toHaveClass('hidden');
    expect(container.querySelector('textarea')).toBe(area);
    expect(area.value).toBe('Second edit.');
  });
});

describe('WorkEditor Work menu on a phone (390 x 664)', () => {
  it('moves Tab from the open trigger into the first entry', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const menuButton = screen.getByLabelText('Work menu');
    await user.click(menuButton);

    // The menu is portaled to the end of <body>; Tab must still reach its first entry.
    await user.keyboard('{Tab}');
    expect(screen.getByRole('button', { name: /Run Adapt/ })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(menuButton).toHaveFocus();
  });

  it('walks every entry with Tab, and leaves the menu only past either end', async () => {
    const user = userEvent.setup();
    await renderEditor();
    const menuButton = screen.getByLabelText('Work menu');
    await user.click(menuButton);
    const entries = [...screen.getByRole('button', { name: 'Versions' }).closest('.overflow-y-auto').querySelectorAll('button:not(:disabled)')];
    expect(entries.length).toBeGreaterThan(5);
    for (const entry of entries) {
      await user.keyboard('{Tab}');
      expect(entry).toHaveFocus();
    }
    await user.keyboard('{Tab}');
    expect(screen.queryByRole('button', { name: 'Versions' })).toBeNull();

    await user.click(menuButton);
    await user.keyboard('{Tab}{Shift>}{Tab}{/Shift}');
    expect(menuButton).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Versions' })).toBeInTheDocument();
  });

  it('closes the menu when the header collapses and does not reopen it on expand', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [collapsed, setCollapsed] = useState(false);
      return (
        <>
          <button onClick={() => setCollapsed((v) => !v)}>Toggle header</button>
          <WorkEditor work={work} onChange={() => {}} headerCollapsed={collapsed} />
        </>
      );
    }
    const router = createMemoryRouter([{ path: '/writers-room', element: <Harness /> }], { initialEntries: ['/writers-room'] });
    render(<RouterProvider router={router} />);
    await act(async () => {});

    await user.click(screen.getByLabelText('Work menu'));
    expect(screen.getByRole('button', { name: 'Versions' })).toBeInTheDocument();

    // fireEvent, not user.click: a real pointer press outside the menu would close it and hide the bug.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Toggle header' })); });
    expect(screen.queryByRole('button', { name: 'Versions' })).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Toggle header' })); });
    expect(screen.queryByRole('button', { name: 'Versions' })).toBeNull();
  });

  // The menu is portaled to <body> and capped to the real space below its
  // trigger, so a short phone viewport scrolls the menu instead of clipping it.
  it('caps the menu height to the space left below the trigger and scrolls inside it', async () => {
    const prevHeight = window.innerHeight;
    window.innerHeight = 664;
    try {
      await renderEditor();
      const menuButton = screen.getByLabelText('Work menu');
      // Trigger 50px from the top: below space = 664 - 50 - 4 (gap) - 8 (padding) = 602px.
      menuButton.getBoundingClientRect = () => ({ top: 10, bottom: 50, left: 300, right: 340, width: 40, height: 40, x: 300, y: 10, toJSON() {} });
      await act(async () => { fireEvent.click(menuButton); });

      const menu = screen.getByRole('button', { name: 'Versions' }).closest('.overflow-y-auto');
      expect(menu).not.toBeNull();
      expect(menu.style.maxHeight).toBe('602px');
      expect(menu.className).toContain('overflow-y-auto');
    } finally {
      window.innerHeight = prevHeight;
    }
  });

  it('runs the last entry instead of treating the press as an outside click', async () => {
    const user = userEvent.setup();
    await renderEditor();
    await user.click(screen.getByLabelText('Work menu'));
    const before = localStorage.getItem('wr.readingTheme');

    // The last entry in the View section toggles the reading theme.
    const last = screen.getByRole('button', { name: /reading theme/i });
    await user.click(last);

    expect(localStorage.getItem('wr.readingTheme')).not.toBe(before);
    expect(screen.queryByRole('button', { name: 'Versions' })).toBeNull();
  });
});

// #9738: async Format / Polish results must not clobber newer local edits.
describe('WorkEditor async buffer ownership (#9738)', () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const type = (area, value) => act(async () => { fireEvent.change(area, { target: { value } }); });
  const openMenuItem = async (name) => {
    await act(async () => { fireEvent.click(screen.getByLabelText('Work menu')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name }) ); });
  };
  // Mirrors the real parent: onChange feeds the saved work back down as the prop.
  function StatefulParent() {
    const [w, setW] = useState(work);
    return <WorkEditor work={w} onChange={setW} />;
  }
  const renderStateful = async () => {
    const router = createMemoryRouter([
      { path: '/writers-room', element: <StatefulParent /> },
    ], { initialEntries: ['/writers-room'] });
    const view = render(<RouterProvider router={router} />);
    await act(async () => {});
    return view;
  };
  const formatResult = { status: 'complete', result: { formattedBody: 'Old formatted text.' } };

  it('says so when promotion left an outdated storyboard behind', async () => {
    render(<Toaster />);
    await renderEditor();
    promoteWritersRoomWorkToPipeline.mockResolvedValueOnce({ series: { id: 'series-a' }, issue: { id: 'issue-a' }, reused: false, storyboardSkipped: true });
    await openMenuItem('Promote to pipeline');

    expect(await screen.findByText(/without the storyboard, because it was made from an older text/)).toBeInTheDocument();
    expect(screen.queryByText('Pipeline series + issue created')).not.toBeInTheDocument();
  });

  it('does not navigate when a Pipeline promotion resolves after leaving the editor', async () => {
    const { router } = await renderEditor();
    const promotion = deferred();
    promoteWritersRoomWorkToPipeline.mockReturnValueOnce(promotion.promise);
    await openMenuItem('Promote to pipeline');

    await act(async () => { await router.navigate('/dashboard'); });
    await act(async () => { promotion.resolve({ series: { id: 'series-a' }, issue: { id: 'issue-a' } }); });

    expect(router.state.location.pathname).toBe('/dashboard');
  });

  it('applies the format result to a clean, untouched editor', async () => {
    const { container } = await renderEditor();
    runWritersRoomAnalysis.mockResolvedValueOnce(formatResult);
    await openMenuItem(/Format pass/);
    expect(container.querySelector('textarea').value).toBe('Old formatted text.');
  });

  it('keeps text typed while the format pass is pending', async () => {
    const { container } = await renderEditor();
    const d = deferred();
    runWritersRoomAnalysis.mockReturnValueOnce(d.promise);
    await openMenuItem(/Format pass/);
    const area = container.querySelector('textarea');
    await type(area, 'Newest prose.');
    await act(async () => { d.resolve(formatResult); });
    expect(area.value).toBe('Newest prose.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('keeps newer prose that was edited and saved before the format response', async () => {
    const { container } = await renderStateful();
    const d = deferred();
    runWritersRoomAnalysis.mockReturnValueOnce(d.promise);
    await openMenuItem(/Format pass/);
    const area = container.querySelector('textarea');
    await type(area, 'Saved newer prose.');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: 'Saved newer prose.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
    await act(async () => { d.resolve(formatResult); });
    expect(area.value).toBe('Saved newer prose.');
  });

  it('ignores a format result for a work the editor has since swapped away from', async () => {
    const d = deferred();
    runWritersRoomAnalysis.mockReturnValueOnce(d.promise);
    const router = (w) => createMemoryRouter([
      { path: '/writers-room', element: <WorkEditor work={w} onChange={() => {}} /> },
    ], { initialEntries: ['/writers-room'] });
    const { container, rerender } = render(<RouterProvider router={router(work)} />);
    await act(async () => {});
    await openMenuItem(/Format pass/);
    const other = { ...work, id: 'wr-work-2', activeDraftVersionId: 'wr-draft-2', activeDraftBody: 'Other work.' };
    await act(async () => { rerender(<RouterProvider router={router(other)} />); });
    await act(async () => { d.resolve(formatResult); });
    expect(container.querySelector('textarea').value).toBe('Other work.');
  });

  const refresh = async () => {
    await act(async () => { fireEvent.click(screen.getByLabelText('Work menu')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Polish/ })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stub polish refresh' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Close Polish' }));
  };

  it('keeps edits made during the polish refresh GET and moves the baseline to the server body', async () => {
    const { container } = await renderEditor();
    const d = deferred();
    getWritersRoomWork.mockReturnValueOnce(d.promise);
    await refresh();
    const area = container.querySelector('textarea');
    await type(area, 'Typed during GET.');
    await act(async () => { d.resolve({ ...work, activeDraftBody: 'Polished body.' }); });
    expect(area.value).toBe('Typed during GET.');
    // Still unsaved relative to the server's polished body.
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('keeps edits that were already dirty when the polish refresh began', async () => {
    const { container } = await renderEditor();
    const area = container.querySelector('textarea');
    await type(area, 'Dirty before refresh.');
    getWritersRoomWork.mockResolvedValueOnce({ ...work, activeDraftBody: 'Polished body.' });
    await refresh();
    expect(area.value).toBe('Dirty before refresh.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('adopts the polished body on a clean editor', async () => {
    const { container } = await renderStateful();
    getWritersRoomWork.mockResolvedValueOnce({ ...work, activeDraftBody: 'Polished body.' });
    await refresh();
    expect(container.querySelector('textarea').value).toBe('Polished body.');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });
});


describe('Writers Room metadata and draft transition safety', () => {
  const versioned = { ...work, drafts: [...work.drafts, { id: 'draft-2', label: 'v2', wordCount: 2 }] };
  const destination = { ...versioned, activeDraftVersionId: 'draft-2', activeDraftBody: 'Destination prose.' };
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };
  const renderPage = async () => {
    getWritersRoomWork.mockResolvedValue(versioned);
    const router = createMemoryRouter([
      { path: '/writers-room/works/:workId', element: <WritersRoom /> },
      { path: '/dashboard', element: <div>Destination page</div> },
    ], { initialEntries: ['/writers-room/works/wr-work-1'] });
    const view = render(<RouterProvider router={router} />);
    await act(async () => {});
    return { ...view, router, area: view.container.querySelector('textarea') };
  };
  const versions = async () => {
    fireEvent.click(screen.getByLabelText('Work menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
    // The Versions panel is a lazy chunk; wait for it to resolve past the loading fallback.
    await screen.findByRole('button', { name: /^v2/ });
  };

  it('merges delayed metadata without restoring prose after a newer save or overwriting unrelated fields', async () => {
    const status = deferred();
    updateWritersRoomWork.mockImplementation((_id, patch) => patch.status ? status.promise : Promise.resolve({ ...versioned, title: 'New title' }));
    const { area } = await renderPage();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'complete' } });
    fireEvent.change(screen.getByLabelText('Work title'), { target: { value: 'New title' } });
    await act(async () => { fireEvent.blur(screen.getByLabelText('Work title')); });
    fireEvent.change(area, { target: { value: 'New saved prose.' } });
    saveWritersRoomDraft.mockResolvedValueOnce({ ...versioned, title: 'New title', activeDraftBody: 'New saved prose.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    await act(async () => { status.resolve({ ...versioned, status: 'complete' }); });
    expect(area).toHaveValue('New saved prose.');
    expect(screen.getByLabelText('Status')).toHaveValue('complete');
    expect(screen.getByLabelText('Work title')).toHaveValue('New title');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });

  it('keeps unsaved prose and drops metadata completion owned by a previous draft', async () => {
    const first = deferred();
    updateWritersRoomWork.mockReturnValueOnce(first.promise);
    const { area } = await renderPage();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'complete' } });
    fireEvent.change(area, { target: { value: 'Unsaved prose.' } });
    await act(async () => { first.resolve({ ...versioned, status: 'complete' }); });
    expect(area).toHaveValue('Unsaved prose.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...versioned, status: 'complete', activeDraftBody: 'Unsaved prose.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    const stale = deferred();
    updateWritersRoomWork.mockReturnValueOnce(stale.promise);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'drafting' } });
    setWritersRoomActiveDraft.mockResolvedValueOnce(destination);
    await versions();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^v2/ })); });
    await act(async () => { stale.resolve({ ...versioned, status: 'drafting' }); });
    expect(area).toHaveValue('Destination prose.');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });

  it('holds editing, repeated switches, shortcuts, snapshots and navigation until a pending switch settles', async () => {
    const pending = deferred();
    setWritersRoomActiveDraft.mockReturnValueOnce(pending.promise);
    const { area, router } = await renderPage();
    const snapshot = screen.getByRole('button', { name: 'Snapshot' });
    await versions();
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    expect(area).toHaveAttribute('readonly');
    expect(snapshot).toBeDisabled();
    expect(snapshot.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Switching draft');
    fireEvent.change(area, { target: { value: 'Must not enter old draft' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    expect(snapshotWritersRoomDraft).not.toHaveBeenCalled();
    expect(setWritersRoomActiveDraft).toHaveBeenCalledOnce();
    expect(area).toHaveValue(work.activeDraftBody);
    await act(async () => { await router.navigate('/dashboard'); });
    expect(router.state.location.pathname).toContain('/writers-room/');
    await act(async () => { pending.resolve(destination); });
    expect(screen.getByText('Destination page')).toBeInTheDocument();
  });

  it('restores controls after switch rejection and prevents switching while saving', async () => {
    const pending = deferred();
    setWritersRoomActiveDraft.mockReturnValueOnce(pending.promise);
    const { area } = await renderPage();
    await versions();
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    await act(async () => { pending.reject(new Error('offline')); });
    expect(area).not.toHaveAttribute('readonly');
    expect(area).toHaveValue(work.activeDraftBody);
    expect(screen.getByRole('button', { name: /^v2/ })).toBeEnabled();
    const save = deferred();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    fireEvent.change(area, { target: { value: 'New prose' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(screen.getByRole('button', { name: /^v2/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    expect(setWritersRoomActiveDraft).toHaveBeenCalledOnce();
    await act(async () => { save.resolve({ ...versioned, activeDraftBody: 'New prose' }); });
    expect(screen.getByRole('button', { name: /^v2/ })).toBeEnabled();
  });

  const openExercise = async () => {
    listWritersRoomExercises.mockResolvedValue([{
      id: 'exercise-1', workId: work.id, status: 'finished', appendedText: 'Sprint prose.', wordsAdded: 2,
    }]);
    fireEvent.click(screen.getByLabelText('Work menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Write for 10' }));
    await act(() => vi.dynamicImportSettled());
    return screen.findByRole('button', { name: 'Add sprint text to draft' });
  };

  it('holds promotion ownership after panel dismissal and excludes save, snapshot, switch, and navigation', async () => {
    const promotion = deferred();
    promoteWritersRoomExercise.mockReturnValueOnce(promotion.promise);
    const { area, router } = await renderPage();
    const promote = await openExercise();
    fireEvent.click(promote);
    fireEvent.click(screen.getByRole('button', { name: 'Close exercise' }));
    expect(area).toHaveAttribute('readonly');
    expect(screen.getByRole('status')).toHaveTextContent('Adding sprint text');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Snapshot' }));
    await versions();
    expect(screen.getByRole('button', { name: /^v2/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    expect(snapshotWritersRoomDraft).not.toHaveBeenCalled();
    expect(setWritersRoomActiveDraft).not.toHaveBeenCalled();
    await act(async () => { await router.navigate('/dashboard'); });
    expect(router.state.location.pathname).toContain('/writers-room/');
    await act(async () => { promotion.resolve({ work: { ...versioned, activeDraftBody: 'The hero wakes. Sprint prose.' } }); });
    expect(screen.getByText('Destination page')).toBeInTheDocument();
    expect(promoteWritersRoomExercise).toHaveBeenCalledOnce();
  });

  it('refuses promotion during a version transaction, then adopts a matching promotion into that destination', async () => {
    const switching = deferred();
    const promotion = deferred();
    setWritersRoomActiveDraft.mockReturnValueOnce(switching.promise);
    promoteWritersRoomExercise.mockReturnValueOnce(promotion.promise);
    const { area } = await renderPage();
    const promote = await openExercise();
    await versions();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
      fireEvent.click(promote);
    });
    expect(promoteWritersRoomExercise).not.toHaveBeenCalled();
    expect(promote).toBeDisabled();
    await act(async () => { switching.resolve(destination); });
    expect(promote).toBeEnabled();
    fireEvent.click(promote);
    fireEvent.click(promote);
    expect(promoteWritersRoomExercise).toHaveBeenCalledOnce();
    await act(async () => { promotion.resolve({ work: { ...destination, activeDraftBody: 'Destination prose. Sprint prose.' } }); });
    expect(area).toHaveValue('Destination prose. Sprint prose.');
    expect(area).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });

});

describe('Writers Room live sync with Film (#24903)', () => {
  const renderPage = async () => {
    getWritersRoomWork.mockResolvedValue(work);
    const router = createMemoryRouter([
      { path: '/writers-room/works/:workId', element: <WritersRoom /> },
    ], { initialEntries: ['/writers-room/works/wr-work-1'] });
    const view = render(<RouterProvider router={router} />);
    await act(async () => {});
    return { area: view.container.querySelector('textarea') };
  };
  const announce = async (payload = { workId: work.id, part: 'body' }) => {
    const handlers = socket.on.mock.calls.filter(([event]) => event === 'writers-room:work-changed').map(([, handler]) => handler);
    expect(handlers.length).toBeGreaterThan(0);
    await act(async () => { handlers.forEach((handler) => handler(payload)); });
  };

  it('adopts a title and body change made elsewhere while the editor is clean', async () => {
    const { area } = await renderPage();
    getWritersRoomWork.mockResolvedValue({ ...work, title: 'Renamed in Film', activeDraftBody: 'The hero runs.' });
    await announce();
    expect(area).toHaveValue('The hero runs.');
    expect(screen.getByLabelText('Work title')).toHaveValue('Renamed in Film');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a title being typed when the text changes elsewhere', async () => {
    const { area } = await renderPage();
    fireEvent.change(screen.getByLabelText('Work title'), { target: { value: 'Half a new ti' } });
    getWritersRoomWork.mockResolvedValue({ ...work, activeDraftBody: 'The hero runs.' });
    await announce();
    expect(area).toHaveValue('The hero runs.');
    expect(screen.getByLabelText('Work title')).toHaveValue('Half a new ti');
  });

  it('keeps an unsaved voice passage through a prose save and sends only the edited list', async () => {
    const voiced = { ...work, voiceExemplars: [{ passage: 'Old passage' }], voiceAntiExemplars: [{ passage: 'Too ornate' }] };
    const { area } = await renderPage();
    getWritersRoomWork.mockResolvedValue({ ...voiced, activeDraftBody: 'The hero runs.' });
    await announce();
    fireEvent.click(screen.getByLabelText('Work menu'));
    fireEvent.click(screen.getByRole('button', { name: 'Voice exemplars' }));
    const passage = await screen.findByDisplayValue('Old passage');
    fireEvent.change(passage, { target: { value: 'A new passage' } });

    fireEvent.change(area, { target: { value: 'The hero hides.' } });
    saveWritersRoomDraft.mockResolvedValueOnce(structuredClone({ ...voiced, activeDraftBody: 'The hero hides.' }));
    await act(async () => { fireEvent.keyDown(window, { key: 's', ctrlKey: true }); });
    expect(saveWritersRoomDraft).toHaveBeenCalled();
    expect(screen.getByDisplayValue('A new passage')).toBeInTheDocument();

    updateWritersRoomWork.mockResolvedValueOnce({ ...voiced, voiceExemplars: [{ passage: 'A new passage' }] });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save voice' })); });
    expect(updateWritersRoomWork).toHaveBeenCalledWith(work.id, { voiceExemplars: [{ passage: 'A new passage' }] }, { silent: true });
  });

  it('refreshes the library list on work-changed', async () => {
    vi.useFakeTimers();
    try {
      await renderPage();
      listWritersRoomWorks.mockClear();
      await announce();
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(listWritersRoomWorks).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps unsaved prose on an external body change and offers Keep editing, then Reload', async () => {
    const { area } = await renderPage();
    await act(async () => { fireEvent.change(area, { target: { value: 'My unsaved prose.' } }); });
    getWritersRoomWork.mockResolvedValue({ ...work, status: 'complete', activeDraftBody: 'Film wrote this.' });
    await announce();
    expect(area).toHaveValue('My unsaved prose.');
    expect(screen.getByLabelText('Status')).toHaveValue('complete');
    expect(screen.getByRole('alert')).toHaveTextContent('changed elsewhere');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(area).toHaveValue('My unsaved prose.');

    await announce();
    fireEvent.click(screen.getByRole('button', { name: 'Reload (discard mine)' }));
    await act(async () => {});
    expect(area).toHaveValue('Film wrote this.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('replays a Film take onto unsaved screenplay prose without a banner, and the next save keeps both (#24978)', async () => {
    const shot = '[[SHOT pier 4s]]\nThe pier at dawn.';
    const screenplay = { ...work, kind: 'screenplay', activeDraftBody: shot, drafts: [{ id: 'wr-draft-1', label: 'v1', contentHash: 'hash-before' }] };
    getWritersRoomWork.mockResolvedValue(screenplay);
    const router = createMemoryRouter([{ path: '/writers-room/works/:workId', element: <WritersRoom /> }], { initialEntries: ['/writers-room/works/wr-work-1'] });
    const view = render(<RouterProvider router={router} />);
    await act(async () => {});
    const area = view.container.querySelector('textarea');
    await act(async () => { fireEvent.change(area, { target: { value: `${shot}\nMy new line.` } }); });
    getWritersRoomWork.mockResolvedValue({ ...screenplay, drafts: [{ id: 'wr-draft-1', label: 'v1', contentHash: 'hash-after' }], activeDraftBody: '[[SHOT pier 4s]]\n[[TAKE pier-1.png]]\nThe pier at dawn.' });
    await announce();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(area.value).toContain('[[TAKE pier-1.png]]');
    expect(area.value).toContain('My new line.');
    saveWritersRoomDraft.mockResolvedValue({ ...screenplay, activeDraftBody: area.value });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Sav/ })); });
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('wr-work-1', area.value, { silent: true, baseDraft: { id: 'wr-draft-1', contentHash: 'hash-after' } });
  });

  // #25940: peer sync merges a work's row before the draft's text is downloaded.
  describe('while the latest text is on its way from another machine', () => {
    const hash = (char) => char.repeat(64);
    const revision = (id, char) => ({ id, label: id, contentHash: hash(char) });
    const older = { ...work, drafts: [revision('wr-draft-1', 'a')] };
    const button = (name) => screen.getByRole('button', { name });
    const press = (name) => act(async () => { fireEvent.click(button(name)); });

    it('keeps what was typed through a refused save and the arrival, then compares and keeps both', async () => {
      const { area } = await renderPage();
      getWritersRoomWork.mockResolvedValue({ ...older, activeDraftTextPending: true });
      await announce({ workId: work.id, part: 'all' });
      expect(screen.getByRole('alert')).toHaveTextContent('not on this machine yet');
      await act(async () => { fireEvent.change(area, { target: { value: 'My line.' } }); });
      saveWritersRoomDraft.mockRejectedValueOnce(Object.assign(new Error('Not here yet'), { code: 'DRAFT_TEXT_PENDING' }));
      await press('Save');
      expect(area).toHaveValue('My line.');

      const arrived = { ...older, activeDraftBody: 'The newer text.', drafts: [revision('wr-draft-1', 'b')] };
      getWritersRoomWork.mockResolvedValue(arrived);
      await announce();
      expect(area).toHaveValue('My line.');
      expect(screen.getByRole('alert')).toHaveTextContent('changed elsewhere');
      await press('Keep editing');
      expect(screen.queryByRole('alert')).toBeNull();
      await announce();
      await press('Compare');
      const drawer = within(screen.getByRole('dialog', { name: 'Compare the two texts' }));
      expect(drawer.getByText(/newer/)).toBeInTheDocument();

      const copied = { ...arrived, activeDraftVersionId: 'wr-draft-2', drafts: [...arrived.drafts, revision('wr-draft-2', 'b')] };
      const saved = { ...copied, activeDraftBody: 'My line.', drafts: [copied.drafts[0], revision('wr-draft-2', 'c')] };
      snapshotWritersRoomDraft.mockResolvedValueOnce(copied);
      saveWritersRoomDraft.mockClear();
      saveWritersRoomDraft.mockResolvedValueOnce(saved);
      getWritersRoomWork.mockResolvedValue(saved);
      await press('Keep both: save mine as a new version');
      expect(snapshotWritersRoomDraft).toHaveBeenLastCalledWith(work.id, undefined, { silent: true, baseDraft: { id: 'wr-draft-1', contentHash: hash('b') } });
      expect(saveWritersRoomDraft).toHaveBeenCalledExactlyOnceWith(work.id, 'My line.', { silent: true, baseDraft: { id: 'wr-draft-2', contentHash: hash('b') } });
      expect(area).toHaveValue('My line.');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('keeps the unsaved text on the new version when only its save fails', async () => {
      const { area } = await renderPage();
      await act(async () => { fireEvent.change(area, { target: { value: 'My line.' } }); });
      const arrived = { ...older, activeDraftBody: 'The newer text.', drafts: [revision('wr-draft-1', 'b')] };
      getWritersRoomWork.mockResolvedValue(arrived);
      await announce();
      await press('Compare');
      const copied = { ...arrived, activeDraftVersionId: 'wr-draft-2', drafts: [...arrived.drafts, revision('wr-draft-2', 'b')] };
      snapshotWritersRoomDraft.mockResolvedValueOnce(copied);
      saveWritersRoomDraft.mockRejectedValueOnce(new Error('offline'));
      getWritersRoomWork.mockResolvedValue(copied);
      await press('Keep both: save mine as a new version');
      expect(area).toHaveValue('My line.');
      saveWritersRoomDraft.mockResolvedValueOnce({ ...copied, activeDraftBody: 'My line.' });
      await press('Save');
      expect(saveWritersRoomDraft).toHaveBeenLastCalledWith(work.id, 'My line.', { silent: true, baseDraft: { id: 'wr-draft-2', contentHash: hash('b') } });
    });

    it('saves the shown text over the missing one only when the writer asks', async () => {
      const { area } = await renderPage();
      getWritersRoomWork.mockResolvedValue({ ...older, activeDraftTextPending: true });
      await announce({ workId: work.id, part: 'all' });
      saveWritersRoomDraft.mockClear();
      saveWritersRoomDraft.mockResolvedValueOnce(older);
      await press('Save my text anyway');
      expect(saveWritersRoomDraft).toHaveBeenCalledExactlyOnceWith(work.id, area.value, expect.objectContaining({ replacePendingText: true }));
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('raises the conflict banner when a save is refused with DRAFT_CONFLICT and reloads on request', async () => {
    const { area } = await renderPage();
    await act(async () => { fireEvent.change(area, { target: { value: 'My unsaved prose.' } }); });
    saveWritersRoomDraft.mockRejectedValueOnce(Object.assign(new Error('Draft changed'), { code: 'DRAFT_CONFLICT' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Sav/ })); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(area).toHaveValue('My unsaved prose.');
    getWritersRoomWork.mockResolvedValue({ ...work, activeDraftBody: 'Server copy.' });
    fireEvent.click(screen.getByRole('button', { name: 'Reload (discard mine)' }));
    await act(async () => {});
    expect(area).toHaveValue('Server copy.');
  });
});
