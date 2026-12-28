import { useEffect, useRef } from 'react';
import RecordThreadsStrip from '../threads/RecordThreadsStrip.jsx';
import { ArrowRight, Bookmark, BookOpen, Bot, Box, Check, Clapperboard, Film, History, Images, LayoutGrid, Music, PanelLeftClose, PanelLeftOpen, Pencil, Play, Scissors, Send, Settings, Trash2, Users } from '../icons';
import { useLocalStorageBool } from '../../hooks/useLocalStorageBool.js';
import CancelRenderButton from './CancelRenderButton.jsx';
import TabPills, { TabPanel } from '../ui/TabPills.jsx';
import Pill from '../ui/Pill.jsx';
import OverflowMenu from '../ui/OverflowMenu.jsx';
import { formatUsd } from '../../lib/formatters.js';
import { MUSIC_VIDEO_PAGES, failedBilledLabel } from '../../lib/musicVideoStages.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// One icon per step: the phone's bottom bar collapses to icons, and a repeated
// glyph would be a repeated destination.
const STAGE_ICONS = {
  setup: Music, story: BookOpen, 'cast-sets': Users, board: LayoutGrid, previz: Box, produce: Clapperboard, review: Film, publish: Send, editor: Scissors, assets: Images, 'making-of': Bookmark, cleanup: Trash2,
};

// The page's scroll body (the route is full-width, so the page owns its
// scroll): a new step scrolls it back to the top. On a phone the whole page
// (`MUSIC_VIDEO_PAGE_ID`, title bar included) scrolls instead, so neither
// header pins down a small screen.
export const MUSIC_VIDEO_SCROLL_ID = 'mv-scroll';
export const MUSIC_VIDEO_PAGE_ID = 'mv-page';
const MOBILE_STAGE_SCROLL_PADDING = 'max-md:scroll-pb-[calc(5rem+env(safe-area-inset-bottom))]';

// The element that really scrolls around `el`. Below md `#mv-scroll` is as tall
// as its content, so sizing anything from its height feeds back into it.
export function musicVideoScroller(el) {
  const body = el.closest(`#${MUSIC_VIDEO_SCROLL_ID}`);
  if (body && getComputedStyle(body).overflowY !== 'visible') return body;
  return el.closest(`#${MUSIC_VIDEO_PAGE_ID}`) || el.closest('main');
}

/**
 * Calls `apply(scroller)` now and whenever that scroller or `header` resizes.
 * A rotation can cross md, so the scroller is looked up every time, and only it
 * and the fixed-height page are observed (never a content-sized `#mv-scroll`).
 * Returns the cleanup.
 */
export function watchMusicVideoScroller(el, header, apply) {
  const page = el.closest(`#${MUSIC_VIDEO_PAGE_ID}`);
  let observed = null;
  const run = () => {
    const scroller = musicVideoScroller(el);
    if (scroller !== observed) {
      if (observed && observed !== page) observer.unobserve(observed);
      if (scroller) observer.observe(scroller);
      observed = scroller;
    }
    if (scroller) apply(scroller);
  };
  const observer = new ResizeObserver(run);
  if (page) observer.observe(page);
  if (header) observer.observe(header);
  run();
  return () => observer.disconnect();
}

const TONE_CLASSES = {
  warn: 'border-port-warning/40 bg-port-warning/10 text-port-warning',
  ok: 'border-port-success/40 bg-port-success/10 text-port-success',
  muted: 'border-port-border bg-port-card text-port-text-muted',
};

/**
 * One state word per step, shared by the step list and the phone's bottom bar:
 * Done, Changed since approval (an approval whose inputs moved, #10141), Needs
 * you (stopped, or the step `describeProjectStatus` names as waiting on the
 * director), In progress, Not started.
 */
export function stepState(entry, { needsYouStage = null } = {}) {
  if (entry.state === 'done' && entry.id !== needsYouStage) return entry.stale ? { word: 'Changed since approval', tone: 'warn' } : { word: 'Done', tone: 'ok' };
  if (entry.state === 'blocked' || entry.id === needsYouStage) return { word: 'Needs you', tone: 'warn' };
  if (entry.stale) return { word: 'Changed since approval', tone: 'warn' };
  if (entry.state === 'active') return { word: 'In progress', tone: 'accent' };
  return { word: 'Not started', tone: 'muted' };
}

const WORD_CLASSES = { ok: 'text-port-success', warn: 'text-port-warning', accent: 'text-port-accent', muted: 'text-port-text-muted' };
const MARK_CLASSES = {
  ok: 'bg-port-success/20 text-port-success',
  warn: 'bg-port-warning text-port-on-warning',
  accent: 'bg-port-accent text-port-on-accent',
  muted: 'bg-port-border text-port-text-muted',
};

// Remembered per browser: a folded rail stays folded across projects and reloads.
export const STEP_RAIL_COLLAPSED_KEY = 'portos.musicVideo.stepRailCollapsed';

/**
 * The steps as a vertical list (md and up): number or check, name, state word and one fact.
 * A finished step is one line: its word and fact stay for screen readers only.
 * Folded, it keeps only the marks (number, check or page icon), naming each step
 * and its state to screen readers and in a tooltip, so the step gets the width.
 */
function StepRail({ stages, stage, onStageChange, needsYouStage, notes, collapsed, onToggle }) {
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const rowClasses = collapsed ? 'justify-center px-0' : 'px-2';
  return (
    <nav aria-label="Steps" className="hidden md:block [&_button:focus-visible]:-outline-offset-2!">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? 'Show steps' : 'Hide steps'}
        title={collapsed ? 'Show steps' : 'Hide steps'}
        className={`mb-1 flex min-h-[36px] w-full items-center gap-2 rounded-lg text-xs text-port-text-muted hover:bg-port-card hover:text-port-text ${rowClasses}`}
      >
        <ToggleIcon size={16} aria-hidden="true" className="shrink-0" />
        {!collapsed && <span>Hide steps</span>}
      </button>
      <ol className="space-y-1">
        {stages.map((entry, index) => {
          const state = stepState(entry, { needsYouStage });
          const selected = entry.id === stage;
          const finished = state.word === 'Done';
          return (
            <li key={entry.id}>
              <button
                type="button"
                onClick={() => onStageChange(entry.id)}
                aria-current={selected ? 'step' : undefined}
                title={collapsed ? `${entry.label}: ${state.word}` : undefined}
                className={`flex w-full min-h-[44px] gap-2 rounded-lg border text-left ${finished ? 'items-center py-1.5 pointer-fine:min-h-[40px]' : 'items-start py-2'} ${rowClasses} ${selected ? 'border-port-accent bg-port-accent/10' : 'border-transparent hover:bg-port-card'}`}
              >
                <span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${MARK_CLASSES[state.tone]}`}>
                  {state.word === 'Done' ? <Check size={13} /> : state.word === 'Changed since approval' ? <History size={13} /> : index + 1}
                </span>
                {collapsed ? <span className="sr-only">{entry.label}, {state.word}</span> : (
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-port-text">{entry.label}</span>
                    <span className={finished ? 'sr-only' : `block text-xs ${WORD_CLASSES[state.tone]}`}>{state.word}</span>
                    {notes?.[entry.id] && <span className={finished ? 'sr-only' : 'block truncate text-xs text-port-text-muted'}>{notes[entry.id]}</span>}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
      {/* Pages beside the steps (Assets): under a rule, with their icon in place of a number. */}
      <ul className="mt-2 space-y-1 border-t border-port-border pt-2">
        {MUSIC_VIDEO_PAGES.map((entry) => {
          const Icon = STAGE_ICONS[entry.id];
          const selected = entry.id === stage;
          return (
            <li key={entry.id}>
              <button
                type="button"
                onClick={() => onStageChange(entry.id)}
                aria-current={selected ? 'page' : undefined}
                title={collapsed ? entry.label : undefined}
                className={`flex w-full min-h-[44px] items-center gap-2 rounded-lg border py-2 text-left ${rowClasses} ${selected ? 'border-port-accent bg-port-accent/10' : 'border-transparent hover:bg-port-card'}`}
              >
                <span aria-hidden="true" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-port-border text-port-text-muted">
                  <Icon size={13} />
                </span>
                <span className={collapsed ? 'sr-only' : 'text-sm font-medium text-port-text'}>{entry.label}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// From `xl` the preview is a sticky right column under the header. Below it,
// it sits in the page above the step, one folded row until opened, rather than
// a bar pinned over the content.
const DOCK_CLASSES = 'min-w-0 max-xl:order-first max-xl:col-span-full xl:sticky xl:top-[calc(var(--mv-header-h,9rem)-0.75rem)] xl:max-h-[calc(var(--mv-scroll-h,100dvh)-var(--mv-header-h,9rem)-2rem)] xl:overflow-y-auto';

/**
 * The Music Video project frame. Its sticky header is the page's only one: the
 * project picker (`headerControls`), version, spend and the one next action, with
 * where the project stands (`status.headline`) when there is no action. Rename,
 * Project settings, `headerMenuItems` and an idle autopilot sit in the overflow
 * menu; a running autopilot keeps its button. The steps run down the left
 * from `md` (a bottom icon bar on a phone), each with its state word and one
 * fact; the open step shows its title and what "done" means, then its content;
 * the preview is docked on the right from `xl` (a mini-player below that).
 *
 * `progress` is `deriveStages(project)`; `nextAction` is `deriveNextAction(…)`;
 * `status` is `describeProjectStatus(…)`; `notes` is `stepNotes(…)`.
 * `attention` is the `NeedsAttentionBanner` element (or null): work the server
 * holds that needs a Resume or Cancel, visible on every step. `autopilot` is
 * `autopilotStatus(…)` (`{ label, short, tone }`) for the header's Autopilot
 * control (or null to hide it);
 * `onOpenSettings(tab)` opens Project settings. `dock` is the `PreviewDock`.
 * `onRename` opens the title editor, which the page hands back as `renameForm`
 * to show in place of the title. `cancelRender` (`{ onCancel, cancelling }`, or
 * null) puts a stop control beside a running final render's progress.
 * `lead` (the step checklist) opens the step; `review` is the step's approval.
 * With `playerFirst` and a `review` the player and the approval sit together at
 * the top of the step; otherwise the player docks at the side and any approval
 * closes the step.
 * `previewExpanded` gives that side player the main column above the step.
 */
export default function MusicVideoLayout({
  project, trackLabel, stage, onStageChange, progress, nextAction, onNextAction, spend, status = null,
  headerControls = null, headerMenuItems = [], editorMenuRef = null, attention = null, dock = null, notes = null, autopilot = null, onOpenSettings = null,
  playerFirst = false, previewExpanded = false, lead = null, review = null, onRename = null, renameForm = null, versionPicker = null, cancelRender = null, children,
}) {
  const [railCollapsed, , toggleRail] = useLocalStorageBool(STEP_RAIL_COLLAPSED_KEY, false);
  const headerRef = useRef(null);
  const renameRef = useSwapFocus(!!renameForm);
  const rootRef = useRef(null);
  const dockRef = useRef(null);
  // On a step reviewed by watching with an approval (Final render) the player is the main
  // element: full width at the top of the step with the approval beside it, not a side column.
  // A watched step with no approval panel (Shots) docks the player at the side too, so the
  // checklist, the shot sheet and the board flow down beside it instead of under an empty gap.
  const sideDock = !!dock && (!playerFirst || !review);
  const expandedDock = sideDock && previewExpanded;
  useEffect(() => {
    if (expandedDock) dockRef.current?.scrollIntoView?.({ block: 'start' });
  }, [expandedDock]);

  // The rail and dock stick just under the header, whose height depends on wrapping.
  useEffect(() => {
    const header = headerRef.current;
    const root = rootRef.current;
    if (!header || !root || typeof ResizeObserver === 'undefined') return undefined;
    // The dock's height fits the page's scroll area, which is shorter than the window whenever
    // the app shows a bar above it; sized to the window, the dock's last panel sat out of reach.
    return watchMusicVideoScroller(root, header, (scroller) => {
      root.style.setProperty('--mv-header-h', `${Math.round(header.getBoundingClientRect().height)}px`);
      root.style.setProperty('--mv-scroll-h', `${scroller.clientHeight}px`);
    });
  }, []);

  useEffect(() => {
    const page = rootRef.current?.closest(`#${MUSIC_VIDEO_PAGE_ID}`);
    if (!page) return undefined;
    // Keep the browser's focus scroll clear of the fixed stage bar on phones.
    page.classList.add(MOBILE_STAGE_SCROLL_PADDING);
    return () => page.classList.remove(MOBILE_STAGE_SCROLL_PADDING);
  }, []);

  // A new step starts at its top, not wherever the last one was scrolled to.
  const shownStage = useRef(stage);
  useEffect(() => {
    if (shownStage.current === stage) return;
    shownStage.current = stage;
    for (const id of [MUSIC_VIDEO_SCROLL_ID, MUSIC_VIDEO_PAGE_ID]) document.getElementById(id)?.scrollTo?.({ top: 0 });
  }, [stage]);

  const needsYouStage = status?.needsYouStage || null;
  const stepTabs = progress.stages.map((entry) => {
    const state = stepState(entry, { needsYouStage });
    return {
      id: entry.id,
      label: entry.label,
      icon: STAGE_ICONS[entry.id],
      // The phone bar is icons only: the state word rides along for screen readers, a dot marks "needs you".
      trailing: (
        <>
          <span className="sr-only">, {state.word}</span>
          {state.tone === 'warn' && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-port-warning" />}
        </>
      ),
    };
  });
  // The phone bar ends with the pages (Assets), icon only like the steps.
  const tabs = [...stepTabs, ...MUSIC_VIDEO_PAGES.map((entry) => ({ id: entry.id, label: entry.label, icon: STAGE_ICONS[entry.id] }))];
  const showSpend = spend.spentUsd > 0 || spend.capUsd > 0 || spend.unpriced > 0 || spend.failedBilled?.count > 0;
  const failedLabel = failedBilledLabel(spend.failedBilled, formatUsd);
  const spendTitle = `Paid generation used, against the cap. Autopilot ${formatUsd(spend.autopilot ?? 0)} · shot takes and tests ${formatUsd(spend.manual ?? 0)} · auto-review ${formatUsd(spend.autoReview ?? 0)}${spend.unpriced ? ` · ${spend.unpriced} unpriced` : ''} (estimates)${failedLabel ? ` · ${failedLabel}` : ''}`;
  const spendPill = (
    <Pill size="xs" tone={spend.capUsd != null && spend.spentUsd >= spend.capUsd ? 'warning' : 'muted'}>
      {formatUsd(spend.spentUsd)}{spend.capUsd != null ? ` / ${formatUsd(spend.capUsd)}` : ' · no cap'}{spend.unpriced ? ' +' : ''}{failedLabel ? ` · ${failedLabel}` : ''}
    </Pill>
  );
  // The pill opens Project settings › Spend: the lanes behind it and the true-up.
  const spendBadge = onOpenSettings ? (
    <button type="button" onClick={() => onOpenSettings('spend')} title={spendTitle} aria-label={`Spend ${formatUsd(spend.spentUsd)}: open the breakdown`}
      className="inline-flex shrink-0 items-center rounded-full focus-visible:ring-2 focus-visible:ring-port-accent min-h-[44px] pointer-fine:sm:min-h-0">
      {spendPill}
    </button>
  ) : <span title={spendTitle}>{spendPill}</span>;
  const stageEntry = [...progress.stages, ...MUSIC_VIDEO_PAGES].find((entry) => entry.id === stage);
  const editing = stage === 'editor';
  // Play runs something; an arrow goes somewhere (a step, or a Project settings tab).
  const ActionIcon = nextAction?.kind === 'run' ? Play : ArrowRight;
  const autopilotIdle = autopilot?.label === 'Autopilot';
  const version = project.version || 1;
  const menuItems = [
    onRename && { id: 'rename', label: `Rename v${version}`, title: 'Rename this version', icon: Pencil, onSelect: onRename },
    onOpenSettings && { id: 'settings', label: 'Project settings', icon: Settings, onSelect: () => onOpenSettings('project') },
    ...headerMenuItems,
    onOpenSettings && autopilotIdle && { id: 'autopilot', label: autopilot.label, icon: Bot, onSelect: () => onOpenSettings('autopilot') },
  ].filter(Boolean);

  return (
    <div ref={rootRef} className={`max-md:pb-[calc(5rem+env(safe-area-inset-bottom))] ${editing ? 'space-y-1.5' : 'space-y-3'}`}>
      <header
        ref={headerRef}
        className="z-30 -mx-4 -mt-4 border-b border-port-border bg-port-bg px-4 py-1 md:sticky md:top-[calc(env(safe-area-inset-top)-1.5rem)] md:-mx-6 md:-mt-6 md:px-6"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 basis-full flex-wrap items-center gap-1 sm:basis-auto">
            {headerControls && <div className="flex min-w-0 items-center gap-2">{headerControls}</div>}
            {renameForm || (
              <div className="flex min-w-0 items-center gap-1">
                {/* The project picker shows the name. */}
                <h2 className="sr-only">{project.name}</h2>
                {versionPicker || <span className="ml-1 shrink-0 rounded border border-port-border px-1.5 text-xs leading-5 text-port-text-muted">v{version}</span>}
              </div>
            )}
            {/* The song usually shares the project's name; name it only when it differs,
                and not on a phone, where the line would push the step down (Song shows it). */}
            {trackLabel && trackLabel !== '—' && trackLabel !== project.name && (
              <p className="flex min-w-0 items-center gap-1 text-xs text-port-text-muted max-sm:hidden">
                <Music size={12} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{trackLabel}</span>
              </p>
            )}
            <RecordThreadsStrip kind="music-video" id={project.id} label={project.name || project.id} className="min-w-0" developedFrom />
          </div>
          {showSpend && spendBadge}
          {status && (
            // With a next action showing, the status is said by that button (and the
            // step list's "needs you"), so it stays for screen readers only.
            <p role="status" aria-label="Project status" className={nextAction ? 'sr-only' : `flex min-h-[36px] min-w-0 items-center rounded-lg border px-2.5 text-xs font-medium sm:text-sm ${TONE_CLASSES[status.tone] || TONE_CLASSES.muted}`}>
              {/* A step that needs you is one tap away: from any other step, the status opens it. */}
              {!nextAction && needsYouStage && needsYouStage !== stage ? (
                <button type="button" onClick={() => onStageChange(needsYouStage)} className="flex min-h-[36px] items-center gap-1 text-left underline-offset-2 hover:underline">
                  {status.headline} <ArrowRight size={12} aria-hidden="true" />
                </button>
              ) : status.headline}
            </p>
          )}
          {nextAction && (
            <button
              type="button"
              onClick={onNextAction}
              disabled={nextAction.disabled}
              title={nextAction.reason}
              aria-label={nextAction.label}
              className={editing ? 'port-studio-btn port-studio-btn-primary' : 'port-btn port-btn-primary flex min-h-[44px] shrink-0 gap-1'}
            >
              <ActionIcon size={14} aria-hidden="true" />
              <span className="sm:hidden">{nextAction.shortLabel || nextAction.label}</span>
              <span className="hidden sm:inline">{nextAction.label}</span>
            </button>
          )}
          {cancelRender && nextAction?.id === 'render-progress' && (
            <CancelRenderButton onCancel={cancelRender.onCancel} cancelling={cancelRender.cancelling} />
          )}
          {autopilot && !autopilotIdle && onOpenSettings && (
            <button
              type="button"
              onClick={() => onOpenSettings('autopilot')}
              aria-label={autopilot.label}
              className={`${editing ? 'port-studio-btn' : 'flex min-h-[44px] shrink-0 items-center gap-1 rounded-lg border px-2.5 text-sm'} ${autopilot.tone === 'warn' ? 'border-port-warning/50 text-port-warning' : 'border-port-border text-port-text'}`}
            >
              <Bot size={15} aria-hidden="true" />
              <span className="sm:hidden">{autopilot.short || autopilot.label}</span>
              <span className="hidden sm:inline">{autopilot.label}</span>
            </button>
          )}
          {editing && <div ref={editorMenuRef} className="flex shrink-0" />}
          <OverflowMenu label="Project actions" items={menuItems} width={256} triggerRef={renameRef} className="shrink-0"
            triggerClassName={editing ? 'port-studio-btn pointer-coarse:min-w-11' : 'port-btn port-btn-secondary min-h-[44px] min-w-[44px]'} />
          {attention}
        </div>
        {nextAction?.disabled && nextAction.reason && <p role="status" className="mt-1 text-xs text-port-text-muted">{nextAction.reason}</p>}
        <nav
          aria-label="Steps"
          className="md:hidden max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:border-t max-md:border-port-border max-md:bg-port-bg max-md:pb-[env(safe-area-inset-bottom)]"
        >
          <TabPills
            tabs={tabs}
            activeTab={stage}
            onChange={onStageChange}
            variant="underline"
            size="sm"
            stretch
            ariaLabel="Music video steps"
            controlsIdPrefix="mv-stage"
          />
        </nav>
      </header>

      {/* One column on a phone, capped at the screen width so a wide control can't push the step off screen. */}
      <div className={`grid grid-cols-[minmax(0,1fr)] items-start gap-4 ${railCollapsed ? 'md:grid-cols-[3rem_minmax(0,1fr)]' : 'md:grid-cols-[13rem_minmax(0,1fr)]'} ${sideDock && !expandedDock ? (railCollapsed ? 'xl:grid-cols-[3rem_minmax(0,1fr)_minmax(20rem,24rem)]' : 'xl:grid-cols-[13rem_minmax(0,1fr)_minmax(20rem,24rem)]') : ''}`}>
        <div className={`hidden md:block md:sticky md:top-[calc(var(--mv-header-h,9rem)-0.75rem)] md:max-h-[calc(var(--mv-scroll-h,100dvh)-var(--mv-header-h,9rem)-2rem)] md:overflow-y-auto ${expandedDock ? 'xl:col-start-1 xl:row-start-1 xl:row-span-2' : ''}`}>
          <StepRail stages={progress.stages} stage={stage} onStageChange={onStageChange} needsYouStage={needsYouStage} notes={notes} collapsed={railCollapsed} onToggle={toggleRail} />
        </div>
        {/* Labelled by its own heading: from md the phone tab bar is hidden and the step list drives it. */}
        <TabPanel
          prefix="mv-stage"
          tabId={stage}
          errorLabel={stageEntry?.title || stageEntry?.label}
          aria-labelledby={`mv-step-title-${stage}`}
          className={`min-w-0 space-y-3 ${expandedDock ? 'xl:col-start-2 xl:row-start-2' : ''}`}
        >
          <div className={stageEntry?.quietTitle ? 'sr-only' : 'space-y-0.5'}>
            <h3 id={`mv-step-title-${stage}`} className="text-xl font-semibold">{stageEntry?.title || stageEntry?.label}</h3>
            {/* The step checklist already says what done means, item by item; the line stands in only without one. */}
            {stageEntry?.doneWhen && !lead && <p className="text-sm text-port-text-muted">{stageEntry.doneWhen}</p>}
          </div>
          {lead}
          {playerFirst && review && (
            <div className={`grid min-w-0 items-start gap-3 ${dock ? 'xl:grid-cols-[minmax(0,3fr)_minmax(20rem,2fr)]' : ''}`}>
              {dock && <div className="min-w-0">{dock}</div>}
              {review}
            </div>
          )}
          {children}
          {!playerFirst && review}
        </TabPanel>
        {/* Resize the same mounted player with grid placement, preserving playback and preview settings. */}
        {sideDock ? <div ref={dockRef} className={expandedDock ? 'min-w-0 max-xl:order-first max-xl:col-span-full xl:col-start-2 xl:row-start-1 xl:scroll-mt-[calc(var(--mv-header-h,9rem)+1rem)]' : DOCK_CLASSES}>{dock}</div> : null}
      </div>
    </div>
  );
}
