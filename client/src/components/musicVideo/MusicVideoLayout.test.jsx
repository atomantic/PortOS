import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import MusicVideoLayout, { STEP_RAIL_COLLAPSED_KEY, stepState } from './MusicVideoLayout.jsx';
import { MUSIC_VIDEO_PAGES, MUSIC_VIDEO_STAGES } from '../../lib/musicVideoStages.js';

vi.mock('../threads/RecordThreadsStrip.jsx', () => ({ default: ({ kind, id }) => <div data-testid="thread-strip" data-kind={kind} data-id={id} /> }));

// Both the step list (md+) and the phone icon bar are "Steps"; only one shows at a time.
const stepNavs = () => screen.getAllByRole('navigation', { name: 'Steps' });
const rail = () => stepNavs().find((nav) => nav.querySelector('ol'));
const phoneBar = () => stepNavs().find((nav) => nav.querySelector('[role="tablist"]'));
const progressFor = (current, states = {}) => ({
  current, stages: MUSIC_VIDEO_STAGES.map((stage) => ({ ...stage, state: states[stage.id] || (stage.id === current ? 'active' : 'todo') })),
});

describe('music-video step navigation', () => {
  it('names billed failed renders in the spend pill (#24697)', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project', version: 2 }} stage="board" trackLabel="Example Track"
      onStageChange={() => {}} progress={progressFor('board')} spend={{ spentUsd: 4.2, capUsd: null, failedBilled: { count: 3, usd: 1.05, unpriced: 0 } }} />);
    expect(screen.getAllByText(/\$4\.20.*3 failed renders billed \(\$1\.05\)/).length).toBeGreaterThan(0);
  });

  it('lists the eight steps with a state word and one fact each, then the pages (Editor, Assets, Cleanup), and opens a step on click', () => {
    const onStageChange = vi.fn();
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project', version: 2 }} stage="board" trackLabel="Example Track"
      onStageChange={onStageChange} progress={progressFor('board', { setup: 'done', 'cast-sets': 'done' })}
      status={{ headline: 'Step 3 of 7: Storyboard needs you', tone: 'warn', needsYouStage: 'board' }}
      notes={{ setup: '4:40 · 70 lyric lines', board: '26 shots' }}
      spend={{ spentUsd: 3, capUsd: 10 }} />);
    expect(stepNavs()).toHaveLength(2);
    const steps = within(rail()).getAllByRole('button').filter((button) => button.getAttribute('aria-expanded') === null);
    expect(steps.map((step) => step.textContent)).toEqual([
      '1Story' + 'Not started',
      'Song' + 'Done' + '4:40 · 70 lyric lines',
      '3Storyboard' + 'Needs you' + '26 shots',
      'Look' + 'Done',
      '5Previz' + 'Not started',
      '6Shots' + 'Not started',
      '7Final render' + 'Not started',
      '8Publish' + 'Not started',
      'Editor', 'Assets', 'Making of', 'Cleanup',
    ]);
    expect(steps[2]).toHaveAttribute('aria-current', 'step');
    fireEvent.click(steps[0]);
    expect(onStageChange).toHaveBeenCalledWith('story');
    fireEvent.click(steps[5]);
    expect(onStageChange).toHaveBeenCalledWith('produce');
    fireEvent.click(steps[8]);
    expect(onStageChange).toHaveBeenCalledWith('editor');
    fireEvent.click(steps[9]);
    expect(onStageChange).toHaveBeenCalledWith('assets');
    // The phone bar says each state to screen readers, since it shows only icons.
    expect(within(phoneBar()).getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Story, Not started', 'Song, Done', 'Storyboard, Needs you', 'Look, Done', 'Previz, Not started', 'Shots, Not started', 'Final render, Not started', 'Publish, Not started', 'Editor', 'Assets', 'Making of', 'Cleanup',
    ]);
    // The step names what "done" means under its title, and labels the panel.
    expect(screen.getByRole('tabpanel', { name: 'Storyboard' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Storyboard' })).toBeInTheDocument();
    expect(screen.getByText(MUSIC_VIDEO_STAGES.find((stage) => stage.id === 'board').doneWhen)).toBeInTheDocument();
    // The track, version and spend stay in the header.
    expect(screen.getByText('Example Track')).toBeInTheDocument();
    expect(screen.getByText('v2')).toBeInTheDocument();
    expect(screen.getByText(/\$3\.00 \/ \$10\.00/)).toBeInTheDocument();
  });

  it('drops the "Done when" line when the step checklist already lists what done means', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="cast-sets"
      onStageChange={vi.fn()} progress={progressFor('cast-sets')} spend={{ spentUsd: 0, capUsd: 0 }}
      lead={<section aria-label="What this step needs">Art direction written</section>} />);
    expect(screen.getByRole('heading', { level: 3, name: 'Look' })).toBeInTheDocument();
    expect(screen.queryByText(MUSIC_VIDEO_STAGES.find((stage) => stage.id === 'cast-sets').doneWhen)).toBeNull();
  });

  it('folds the step list to its marks and remembers the choice', () => {
    localStorage.removeItem(STEP_RAIL_COLLAPSED_KEY);
    const onStageChange = vi.fn();
    const props = {
      project: { id: 'example-project', name: 'Example Project' }, stage: 'board', onStageChange,
      progress: progressFor('board', { setup: 'done' }), spend: { spentUsd: 0 }, notes: { board: '26 shots' },
    };
    const { unmount } = render(<MusicVideoLayout {...props} />);
    fireEvent.click(within(rail()).getByRole('button', { name: 'Hide steps' }));
    // Folded: no names, notes or state words on screen, but each step still names itself and opens.
    expect(within(rail()).queryByText('26 shots')).toBeNull();
    const storyboard = within(rail()).getByRole('button', { name: /Storyboard, In progress/ });
    expect(storyboard).toHaveAttribute('title', 'Storyboard: In progress');
    fireEvent.click(within(rail()).getByRole('button', { name: /^Assets$/ }));
    expect(onStageChange).toHaveBeenCalledWith('assets');
    unmount();
    // A reload keeps it folded until it is opened again.
    render(<MusicVideoLayout {...props} />);
    const show = within(rail()).getByRole('button', { name: 'Show steps' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(show);
    expect(within(rail()).getByText('26 shots')).toBeInTheDocument();
    expect(localStorage.getItem(STEP_RAIL_COLLAPSED_KEY)).toBe('0');
  });

  it('says where the project stands in one line, and a status error marks no step as needing you', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="cast-sets"
      onStageChange={() => {}} progress={progressFor('cast-sets')} spend={{ spentUsd: 0 }}
      status={{ headline: 'Status unavailable: offline', tone: 'warn', needsYouStage: null }} />);
    const status = screen.getByRole('status', { name: 'Project status' });
    expect(status).toHaveTextContent(/^Status unavailable: offline$/);
    expect(within(rail()).queryByText('Needs you')).not.toBeInTheDocument();
  });

  it('opens Project settings and its Autopilot tab from the header', () => {
    const onOpenSettings = vi.fn();
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="setup"
      onStageChange={() => {}} progress={progressFor('setup')} spend={{ spentUsd: 0 }}
      autopilot={{ label: 'Autonomous run: writing the lyric draft', short: 'Autopilot running', tone: 'muted' }} onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByRole('button', { name: 'Project actions' }));
    expect(screen.queryByRole('menuitem', { name: /Autonomous run/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Project settings' }));
    expect(onOpenSettings).toHaveBeenLastCalledWith('project');
    const autopilot = screen.getByRole('button', { name: /Autonomous run: writing the lyric draft/ });
    // A phone shows the short label so the sticky header stays one row.
    expect(autopilot.querySelector('.sm\\:hidden')).toHaveTextContent('Autopilot running');
    fireEvent.click(autopilot);
    expect(onOpenSettings).toHaveBeenLastCalledWith('autopilot');
  });

  it('holds rename, settings, the page\'s actions and an idle autopilot in one keyboard-operable menu (#25816)', async () => {
    const onOpenSettings = vi.fn();
    const onRename = vi.fn();
    const onReview = vi.fn();
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project', version: 3 }} stage="setup"
      onStageChange={() => {}} progress={progressFor('setup')} spend={{ spentUsd: 0 }} onOpenSettings={onOpenSettings} onRename={onRename}
      autopilot={{ label: 'Autopilot', short: 'Autopilot', tone: 'muted' }} headerMenuItems={[{ id: 'review', label: 'Request review', onSelect: onReview }]} />);
    expect(screen.queryByRole('button', { name: /Autopilot|Rename|Project settings|Request review/ })).toBeNull();
    const trigger = screen.getByRole('button', { name: 'Project actions' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename v3' })).toHaveFocus());
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Rename v3', 'Project settings', 'Request review', 'Autopilot']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename v3' }));
    expect(onRename).toHaveBeenCalledTimes(1);
    for (const name of ['Request review', 'Autopilot']) {
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole('menuitem', { name }));
    }
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledWith('autopilot');
  });

  it('draws a finished step as one line and keeps the word and fact on steps that need the director (#25816)', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="board" onStageChange={() => {}}
      progress={progressFor('board', { setup: 'done', story: 'blocked' })} spend={{ spentUsd: 0 }} notes={{ setup: 'Example song', story: 'One question' }} />);
    const list = within(rail());
    // Still read out, not drawn.
    expect(list.getByText('Done')).toHaveClass('sr-only');
    expect(list.getByText('Example song')).toHaveClass('sr-only');
    expect(list.getByText('Needs you')).not.toHaveClass('sr-only');
    expect(list.getByText('One question')).not.toHaveClass('sr-only');
  });

  it('keeps the project name from a long next action on a phone (#10170)', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project Name' }} stage="board"
      onStageChange={() => {}} progress={progressFor('board')} spend={{ spentUsd: 1.2, capUsd: 10 }}
      nextAction={{ id: 'review-production', kind: 'goto', label: 'Review timed storyboard', shortLabel: 'Board' }}
      onNextAction={() => {}} />);
    // The picker shows the name; the heading is for screen readers, so no action can squeeze it.
    expect(screen.getByRole('heading', { level: 2, name: 'Example Project Name' })).toHaveClass('sr-only');
    const action = screen.getByRole('button', { name: 'Review timed storyboard' });
    expect(action.querySelector('.sm\\:hidden')).toHaveTextContent('Board');
  });

  it('lets the next action carry the status', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="board"
      onStageChange={() => {}} progress={progressFor('board')} spend={{ spentUsd: 0 }}
      status={{ headline: 'Step 3 of 7: Storyboard needs you', tone: 'warn', needsYouStage: 'board' }}
      nextAction={{ id: 'review-production', kind: 'goto', label: 'Review timed storyboard' }} onNextAction={() => {}} />);
    expect(screen.getByRole('status', { name: 'Project status' })).toHaveClass('sr-only');
  });

  it('keeps every step and Assets in the phone icon bar, each with its own icon', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="publish"
      onStageChange={() => {}} progress={progressFor('publish')} spend={{ spentUsd: 0 }} />);
    const navigation = within(phoneBar());
    expect(navigation.queryByRole('combobox')).not.toBeInTheDocument();
    const tabs = navigation.getAllByRole('tab');
    expect(tabs).toHaveLength(MUSIC_VIDEO_STAGES.length + MUSIC_VIDEO_PAGES.length);
    const icons = tabs.map((tab) => tab.querySelector('svg')?.getAttribute('class'));
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(tabs.length);
    expect(navigation.getByRole('tab', { name: /^Publish/ })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('phone layout', () => {
  it('pins neither the header nor the preview below md: the step gets the screen', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="review"
      onStageChange={() => {}} progress={progressFor('review')} spend={{ spentUsd: 0 }}
      dock={<aside aria-label="Preview">preview</aside>} />);
    const header = screen.getByRole('heading', { level: 2, name: 'Example Project' }).closest('header');
    expect(header.className).toMatch(/(^|\s)md:sticky(\s|$)/);
    expect(header.className).not.toMatch(/(^|\s)sticky(\s|$)/);
    const dock = screen.getByRole('complementary', { name: 'Preview' }).parentElement;
    expect(dock.className).not.toMatch(/fixed/);
    // Below xl the preview row sits above the step, across the full width.
    expect(dock.className).toMatch(/max-xl:order-first/);
  });
});

describe('player-first steps', () => {
  const renderStep = (playerFirst) => render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="board"
    onStageChange={() => {}} progress={progressFor('board')} spend={{ spentUsd: 0 }} playerFirst={playerFirst}
    lead={<section aria-label="Checklist">checklist</section>}
    review={<section aria-label="Approval">approve</section>}
    dock={<aside aria-label="Preview">preview</aside>}>
    <section aria-label="Work">work</section>
  </MusicVideoLayout>);

  it('puts the player and the approval side by side at the top of a step reviewed by watching', () => {
    renderStep(true);
    const panel = screen.getByRole('tabpanel');
    const order = ['Checklist', 'Preview', 'Approval', 'Work'].map((name) => within(panel).getByRole(name === 'Preview' ? 'complementary' : 'region', { name }));
    for (let i = 1; i < order.length; i += 1) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // Uniquely catches the Shots step stacking its checklist over a full-width player again.
  it('docks the player in the side column when the step has no approval panel, so the work flows beside it', () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="board"
      onStageChange={() => {}} progress={progressFor('board')} spend={{ spentUsd: 0 }} playerFirst
      lead={<section aria-label="Checklist">checklist</section>} dock={<aside aria-label="Preview">preview</aside>}>
      <section aria-label="Work">work</section>
    </MusicVideoLayout>);
    const panel = screen.getByRole('tabpanel');
    // Checklist and work share the step column; the player sits outside it, in the sticky side column.
    expect(within(panel).getByRole('region', { name: 'Checklist' })).toBeTruthy();
    expect(within(panel).getByRole('region', { name: 'Work' })).toBeTruthy();
    expect(within(panel).queryByRole('complementary', { name: 'Preview' })).toBeNull();
    const dockCell = screen.getByRole('complementary', { name: 'Preview' }).parentElement;
    expect(dockCell.className).toMatch(/xl:sticky/);
    expect(dockCell.parentElement.className).toMatch(/xl:grid-cols-\[13rem_minmax\(0,1fr\)_minmax\(20rem,24rem\)\]/);
  });

  it('docks the player at the side and closes the step with the approval otherwise', () => {
    renderStep(false);
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).queryByRole('complementary', { name: 'Preview' })).toBeNull();
    expect(panel.lastElementChild).toHaveAccessibleName('Approval');
  });
});

describe('stepState', () => {
  it('uses one word per state, flagging a changed approval and the step that waits on the director', () => {
    const at = (entry, needsYouStage = null) => stepState({ id: 'board', ...entry }, { needsYouStage }).word;
    expect(at({ state: 'done' })).toBe('Done');
    expect(at({ state: 'done', stale: true })).toBe('Changed since approval');
    expect(at({ state: 'blocked' })).toBe('Needs you');
    expect(at({ state: 'active' }, 'board')).toBe('Needs you');
    // An approval on a later step marks that step, not the first unfinished one.
    expect(at({ state: 'todo' }, 'board')).toBe('Needs you');
    expect(at({ state: 'active' }, 'cast-sets')).toBe('In progress');
    expect(at({ state: 'active' })).toBe('In progress');
    expect(at({ state: 'todo', stale: true })).toBe('Changed since approval');
    expect(at({ state: 'todo' })).toBe('Not started');
  });
});

describe('music-video threads', () => {
  it("shows this project's threads under the music-video kind in the header", () => {
    render(<MusicVideoLayout project={{ id: 'example-project', name: 'Example Project' }} stage="cast-sets"
      onStageChange={() => {}} progress={progressFor('cast-sets')} spend={{ spentUsd: 0 }} />);
    const strip = screen.getByTestId('thread-strip');
    expect(strip.dataset.kind).toBe('music-video');
    expect(strip.dataset.id).toBe('example-project');
  });
});
