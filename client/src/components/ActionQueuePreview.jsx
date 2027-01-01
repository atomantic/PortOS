// Previews queued actions with a custom title, source filter, queue override, and selection callback.

import { useId } from 'react';
import { Link, useLocation } from '../lib/router/index.js';
import { useActionQueue } from '../hooks/useActionQueue';
import { formatCount } from '../lib/formatters';

import { actionSelectionLink, isOptionalSoftwareUpdate } from '../lib/actionQueueMeta';
import { buildPostLauncherLink } from '../lib/returnPath.js';
import { Target } from './icons';
import BrainQuestionCard from './brain/BrainQuestionCard';
import PostMoreOptionsLink from './meatspace/post/PostMoreOptionsLink.jsx';
import PostPromptShown from './meatspace/post/PostPromptShown.jsx';

export { actionSelectionLink, isOptionalSoftwareUpdate };

const DAILY_POST_ID = 'product:daily-post';
const isBrainQuestion = (item) => item.source === 'brain-question';

// Reserve one slot inside the preview cap for product:daily-post so higher-severity
// optional items (e.g. creative-feedback) do not evict it from default dashboards.
function selectPreviewItems(items, limit) {
  const visible = items.slice(0, limit);
  if (visible.some((item) => item.id === DAILY_POST_ID)) return visible;
  const dailyPost = items.find((item) => item.id === DAILY_POST_ID);
  return dailyPost ? [...items.slice(0, limit - 1), dailyPost] : visible;
}

/** The same canonical rows and failure contract in every compact surface. */
export default function ActionQueuePreview({ title = 'Actions', sources, queue, onSelect, compact = false, summary, surface = 'review' }) {
  const { pathname, search } = useLocation();
  const returnTo = `${pathname}${search}`;
  const live = useActionQueue();
  const { data, loading, error } = queue || live;
  const heading = useId();
  const items = (data?.items || []).filter((item) => !sources || sources.includes(item.source));
  const required = items.filter((item) => item.required === true);
  const question = items.filter(isBrainQuestion);
  const optional = items.filter((item) => item.isRecommendation === true && !isBrainQuestion(item));
  const sourceStates = Object.entries(data?.sources || {})
    .filter(([source]) => !sources || sources.includes(source));
  const unavailable = sourceStates.filter(([, state]) => state.availability === 'unavailable' || state.available === false);
  const limited = sourceStates.filter(([, state]) => state.truncation);
  const incomplete = sourceStates.filter(([, state]) => state.incomplete);
  const morePages = sourceStates.some(([, state]) => state.lowerBound > state.shown)
    || (!sources && Boolean(data?.nextCursor));
  // Older servers may not identify the partial source. Keep that uncertainty,
  // but do not spread another source's preview cap into a filtered widget.
  const unknownPartial = data?.partial && sourceStates.length === 0;
  const lowerBound = unavailable.length > 0 || limited.length > 0 || incomplete.length > 0 || morePages || unknownPartial || Boolean(error);
  const checksIncomplete = lowerBound && required.length === 0;
  const software = compact ? optional.filter(isOptionalSoftwareUpdate) : [];
  const groups = [
    { label: 'Required', items: required },
    { label: 'Question', items: question },
    { label: 'Software updates', items: software },
    { label: 'Optional recommendations', items: compact ? optional.filter(item => !isOptionalSoftwareUpdate(item)) : optional },
  ];
  // The dashboard's Daily recommendations card hides itself when it has nothing
  // to show: while the first load is pending, and once it settles on an empty
  // day. Failures and incomplete checks keep the card so they stay visible.
  if (summary && !lowerBound && (!data || items.length === 0)) return null;
  const allActions = (
    <Link
      to="/review?view=today"
      onClick={onSelect}
      className="port-hit-target-24 inline-flex items-center rounded text-xs text-port-accent underline-offset-4 transition-colors hover:text-port-accent-text hover:underline focus:outline-hidden focus:ring-2 focus:ring-port-accent pointer-coarse:min-h-[44px]"
    >
      {summary ? 'View all actions' : 'Open Actions'}
    </Link>
  );
  const retryButton = (
    <button
      type="button"
      onClick={live.refetch}
      className="port-hit-target-24 inline-flex items-center justify-center rounded border border-port-warning/40 bg-port-warning/10 px-2.5 py-1 text-xs font-medium text-port-warning-text transition-colors hover:bg-port-warning/20 focus:outline-hidden focus:ring-2 focus:ring-port-accent pointer-coarse:min-h-[44px]"
    >
      Retry
    </button>
  );
  return (
    <section
      className={compact
        ? '@container flex flex-col p-4'
        : `@container h-full flex flex-col bg-port-card border border-port-border rounded-xl ${summary ? 'px-3 py-1.5' : 'p-4'}`}
      aria-labelledby={heading}
    >
      <div className={`shrink-0 flex flex-wrap items-center justify-between gap-x-3 ${summary ? 'gap-y-0.5' : 'gap-y-1.5 mb-3'}`}>
        <h2 id={heading} className="text-sm font-semibold text-port-text">{title}</h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {data && checksIncomplete && <span className="text-xs text-port-text-muted">Checks incomplete</span>}
          {data && !checksIncomplete && ((!compact && !summary) || required.length > 0) && (
            <span className="text-xs text-port-warning">{lowerBound ? 'At least ' : ''}{formatCount(required.length)} {summary ? 'required in this view' : 'required'}</span>
          )}
          {allActions}
        </div>
      </div>
      <div className={compact ? 'min-w-0' : 'min-h-0 flex-1 overflow-y-auto'}>
        {loading && !data && <p role="status" className="text-sm text-port-text-muted">Loading actions…</p>}
        {error && (
          <div role="alert" className="mb-2 flex flex-col gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 px-3 py-2 @sm:flex-row @sm:items-center @sm:justify-between">
            <p className="min-w-0 text-xs leading-snug text-port-warning">
              {data ? 'Actions could not refresh. Showing the last known actions.' : 'Actions unavailable.'}
            </p>
            <div className="flex shrink-0 items-center gap-3">{retryButton}</div>
          </div>
        )}
        {unavailable.length > 0 && (
          <div role="status" className="mb-2 flex flex-col gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 px-3 py-2 @sm:flex-row @sm:items-center @sm:justify-between">
            <div className="min-w-0 space-y-0.5 text-xs leading-snug">
              <p className="text-port-warning">Some action sources are unavailable.</p>
              {incomplete.length > 0 && (
                <p className="text-port-text-muted">Some action checks are unverified; automatic checks will retry.</p>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-3">
              {retryButton}
              <Link
                to="/review?view=today"
                onClick={onSelect}
                className="port-hit-target-24 inline-flex items-center rounded text-xs text-port-accent underline underline-offset-4 transition-colors hover:text-port-accent-text focus:outline-hidden focus:ring-2 focus:ring-port-accent pointer-coarse:min-h-[44px]"
              >
                View source details
              </Link>
            </div>
          </div>
        )}
        {unavailable.length === 0 && incomplete.length > 0 && (
          <p role="status" className="text-xs text-port-text-muted mb-2">Some action checks are unverified; automatic checks will retry.</p>
        )}
        {limited.length > 0 && <p className="text-xs text-port-text-muted mb-2">Showing a limited preview of available actions. Open Actions for source details.</p>}
        {unknownPartial && <p role="status" className="text-xs text-port-text-muted mb-2">Action counts are incomplete. Open Actions for source details.</p>}
        {morePages && <p className="text-xs text-port-text-muted mb-2">More actions are available in Open Actions.</p>}
        {data && !lowerBound && items.length === 0 && <p className="text-sm text-port-text-muted">{compact ? 'No action items' : 'All caught up!'}</p>}
        {groups.map((group) => group.items.length > 0 && (
          <div key={group.label} className={summary ? 'mb-1' : 'mb-3'}>
            {(!summary || group.label === 'Required') && <h3 className="text-xs text-port-text-muted mb-1">{group.label}</h3>}
            <ul aria-label={group.label} className="space-y-1">
              {selectPreviewItems(group.items, summary ? 3 : 5).map((item) => (item.id === DAILY_POST_ID ? (
                // Starts the drill itself instead of opening the action's details first.
                <li key={item.id} data-action-id={item.id} className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
                  <PostPromptShown surface={surface} />
                  <Link to={buildPostLauncherLink({ from: surface, returnTo })} onClick={onSelect} className="block min-h-[44px] min-w-[min(100%,11rem)] flex-1 p-2 rounded hover:bg-port-border/50 focus:outline-hidden focus:ring-2 focus:ring-port-accent">
                    <span className="block text-sm text-port-text break-words">{item.title}</span>
                    <span className="block text-xs text-port-text-muted">{item.drillLabel}</span>
                  </Link>
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-0.5">
                    {item.benchmarkDue === true && (
                      <Link
                        to={buildPostLauncherLink({ start: 'benchmark', from: surface, returnTo })}
                        onClick={onSelect}
                        className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded px-2 text-xs font-medium text-port-text-muted hover:text-port-text hover:underline focus:outline-hidden focus:ring-2 focus:ring-port-accent"
                      >
                        <Target size={13} aria-hidden="true" />
                        Benchmark due
                      </Link>
                    )}
                    <PostMoreOptionsLink from={surface} returnTo={returnTo} onClick={onSelect} />
                  </div>
                </li>
              ) : (
                <li key={item.id} data-action-id={item.id}>
                  {isBrainQuestion(item) ? (
                    <BrainQuestionCard onLeave={onSelect} question={{
                      id: item.id.slice('brain-question:'.length), title: item.title, summary: item.summary,
                      link: { to: item.drillTo, label: item.drillLabel },
                    }} />
                  ) : (
                    <Link to={actionSelectionLink(item.id)} onClick={onSelect} className="block min-h-[44px] p-2 rounded hover:bg-port-border/50 focus:outline-hidden focus:ring-2 focus:ring-port-accent">
                      <span className="block text-sm text-port-text break-words">{item.title}</span>
                      {(!summary || item.required) && <span className="block text-xs text-port-text-muted line-clamp-2">{item.reason || item.summary}</span>}
                    </Link>
                  )}
                </li>
              )))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
