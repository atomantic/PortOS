import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { compareSide, draft, open, projectSummary } from '../test/filmPageMocks.jsx';
import { getFilmVersionChanges, getWritersRoomWork, listFilmVersions } from '../services/apiWritersRoom.js';

const body = `INT. HALL - DAY

[[SHOT a 4s]]
[[TAKE a.png]]
One.

[[SHOT b 4s]]
[[TAKE new.png]]
Two.

[[SHOT c 4s]]
[[TAKE c.png]]
Three.

[[SHOT d 4s]]
[[TAKE d.png]]
Four.`;

const work = {
  ...draft, activeDraftBody: body, activeDraftVersionId: 'two',
  drafts: [{ id: 'one', label: 'Rough cut' }, { id: 'two', label: 'Fixes', createdFromVersionId: 'one' }],
};
const still = (filename) => ({ filename, video: false, src: `/data/images/${filename}` });

describe('Film version changes', () => {
  let now = 0;
  let frames = [];
  const advance = (seconds) => act(() => {
    now += seconds * 1000;
    const due = frames;
    frames = [];
    due.forEach((tick) => tick(now));
  });

  beforeEach(() => {
    now = 0;
    frames = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('requestAnimationFrame', (tick) => frames.push(tick));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    getWritersRoomWork.mockResolvedValue(work);
    getFilmVersionChanges.mockResolvedValue({
      draftId: 'two', since: 'one', soundtrack: false, look: false,
      shots: [{ shotId: 'b', changes: ['take'], from: 1, to: 2, before: still('old.png'), after: still('new.png') }],
    });
    listFilmVersions.mockResolvedValue({ versions: [
      { id: 'one', runtimeSec: 12, since: null, changed: null },
      { id: 'two', runtimeSec: 16, since: 'one', changed: 1, soundtrack: false, look: false },
    ] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const projectMenu = () => projectSummary().parentElement;
  // The list lives under Version in the Project menu.
  const openChanges = async () => {
    const button = await screen.findByRole('button', { name: '1 shot changed since Rough cut' });
    projectMenu().open = true;
    expect(within(screen.getByRole('region', { name: 'Version' })).getByRole('button', { name: button.textContent })).toBe(button);
    fireEvent.click(button);
  };
  const stageShot = (name) => screen.queryByRole('heading', { name: 'INT. HALL - DAY' })?.previousSibling?.textContent.includes(`· ${name}`);

  it('lists what changed, plays only that shot with a second either side, and stops', async () => {
    open('/film/example/shot/a');
    await openChanges();
    const list = screen.getByRole('list', { name: 'Changed shots' });
    expect(list).toHaveTextContent('Shot 2 · b (was shot 1)New take');
    expect(within(list).getByRole('img', { name: 'Shot b before' }).getAttribute('src')).toContain('old');

    fireEvent.click(screen.getByRole('button', { name: 'Play changes' }));
    expect(projectMenu().open).toBe(false);
    // Shot b runs 4 s to 8 s, so playback starts at 3 s, inside shot a.
    // The transport reads the clock on animation frames, which this test drives.
    // jsdom applies no CSS, so the one-column Stage transport is present beside the Timeline's button.
    await waitFor(() => { advance(0); screen.getAllByRole('button', { name: 'Pause' }); });
    expect(stageShot('a')).toBe(true);
    advance(1.5);
    expect(stageShot('b')).toBe(true);
    advance(4);
    expect(stageShot('c')).toBe(true);
    advance(1);
    advance(0);
    expect(screen.queryAllByRole('button', { name: 'Pause' })).toHaveLength(0);
    advance(5);
    expect(stageShot('c')).toBe(true);
    expect(stageShot('d')).toBe(false);
  });

  it('opens the compare view with the old take on the left and the new one on the right', async () => {
    open('/film/example/script');
    await openChanges();
    fireEvent.click(screen.getByRole('button', { name: 'Compare takes of shot b' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Shot editor' }));
    expect(compareSide(dialog, 'Left').getByRole('img', { name: 'Previous version' }))
      .toHaveAttribute('src', '/data/images/old.png');
    expect(compareSide(dialog, 'Right').getByRole('img'))
      .toHaveAttribute('src', '/data/images/new.png');
  });

  it('shows name, length and change count in the version list, read only once it opens', async () => {
    open('/film/example/shot/a');
    fireEvent.click(await waitFor(() => projectSummary()));
    expect(listFilmVersions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Active version: Fixes' }));
    const list = screen.getByRole('list', { name: 'Versions' });
    await waitFor(() => expect(list).toHaveTextContent('1 shot changed'));
    expect(within(list).getByRole('button', { name: /Rough cut/ })).toHaveTextContent('0:12');
  });

  it('keeps long version names inside the Project menu, with the full name as a tooltip', async () => {
    open('/film/example/shot/a');
    const active = await screen.findByRole('button', { name: 'Active version: Fixes' });
    const changed = await screen.findByRole('button', { name: '1 shot changed since Rough cut' });
    // jsdom has no layout, so check the classes that cap each button at the menu width and end its label in an ellipsis.
    for (const [button, title] of [[active, 'Active version: Fixes'], [changed, '1 shot changed since Rough cut']]) {
      expect(button).toHaveClass('max-w-full');
      expect(button).toHaveAttribute('title', title);
      expect(button.firstElementChild).toHaveClass('truncate');
      expect(button.parentElement).toHaveClass('min-w-0', 'max-w-full');
    }
    expect(projectMenu().querySelector(':scope > div')).toHaveClass('overflow-x-hidden');
  });
});
