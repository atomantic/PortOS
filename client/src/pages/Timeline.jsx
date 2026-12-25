import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { CalendarClock, ChevronLeft, ChevronRight, Download } from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import UrlDateInput from '../components/ui/UrlDateInput';
import PageHeader from '../components/PageHeader';
import TimelineImportPanels, { IMPORT_SOURCE_COUNT } from '../components/timeline/TimelineImportPanels';
import TimelineEventRow from '../components/timeline/TimelineEventRow';
import TimelineSearch from '../components/timeline/TimelineSearch';
import { usePagedCollection } from '../hooks/usePagedCollection';
import { useSocketEvent } from '../hooks/useSocketEvent';
import { getTimelineDay } from '../services/apiTimeline.js';
import { formatCount, formatWeekdayDate, localDateKey, shiftISODate } from '../lib/formatters';

function Histogram({ histogram, hour, onSelect }) {
  const max = Math.max(1, ...histogram.map((bucket) => bucket.count));
  return (
    <div className="rounded border border-port-border bg-port-card p-3">
      <div className="mb-2 text-xs font-medium text-gray-400">Activity by hour</div>
      <div className="overflow-x-auto">
        <div className="min-w-[624px] px-0.5">
          <div className="flex h-16 items-end gap-0.5" role="group" aria-label="Hourly activity histogram">
            {histogram.map((bucket) => {
              const label = `${bucket.hour}:00 — ${bucket.count} event(s)`;
              return (
                <button
                  key={bucket.hour}
                  type="button"
                  onClick={() => onSelect(bucket.hour)}
                  aria-label={label}
                  title={label}
                  aria-pressed={hour === bucket.hour}
                  className="flex h-full flex-1 flex-col items-center justify-end rounded-t hover:bg-port-border aria-pressed:bg-port-accent/20 focus-visible:outline focus-visible:-outline-offset-2! focus-visible:outline-port-accent"
                >
                  <div
                    className={`w-full rounded-t ${bucket.count ? 'bg-port-accent' : 'bg-port-border'}`}
                    style={{ height: `${Math.max(2, (bucket.count / max) * 56)}px` }}
                  />
                </button>
              );
            })}
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-gray-500">
            <span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>11p</span>
          </div>
        </div>
      </div>
    </div>
  );
}

const EMPTY_HISTOGRAM = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));

export default function Timeline() {
  const { date: dateParam } = useParams();
  const navigate = useNavigate();
  // Bare /timeline sends NO date — the server defaults to "today" in the USER's
  // configured timezone (which may differ from this browser's). The response
  // carries both the resolved `date` and the server's `today`, so the display
  // and the Today/next-day gates follow the server's day, not the browser's.
  const urlDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam || '') ? dateParam : null;

  const [searchParams, setSearchParams] = useSearchParams();
  const sources = [...new Set(searchParams.getAll('sources').flatMap((value) => value.split(','))
    .map((source) => source.trim()).filter(Boolean))];
  const sourceQuery = sources.join(',');
  const hourParam = searchParams.get('hour');
  const hour = /^([01]?\d|2[0-3])$/.test(hourParam ?? '') ? Number(hourParam) : null;
  const filtered = sources.length > 0 || hour != null;

  const updateFilters = (nextSources, nextHour) => {
    setSearchParams((params) => {
      if (nextSources.length) params.set('sources', nextSources.join(','));
      else params.delete('sources');
      if (nextHour != null) params.set('hour', String(nextHour));
      else params.delete('hour');
      return params;
    });
  };
  const toggleSource = (source) => updateFilters(
    sources.includes(source) ? sources.filter((item) => item !== source) : [...sources, source],
    hour,
  );

  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const { events, eventPage, ...day } = await getTimelineDay({
      date: cursor?.date ?? urlDate,
      sources: sourceQuery,
      hour,
      // Once a day is displayed, pin subsequent requests to that resolved date.
      // This also keeps a cursor valid across midnight on the undated route.
      before: cursor?.before,
      limit: 300,
      signal,
      silent: true,
    });
    return { items: events.toReversed(), meta: { ...day, urlDate }, nextCursor: eventPage?.nextBefore
      ? { date: day.date, before: eventPage.nextBefore }
      : null };
  }, [urlDate, sourceQuery, hour]);
  const { items, meta, loading, error, loaded, hasMore, loadMore, refreshFirst, mergeFirst } = usePagedCollection(fetchPage, { replaceOnRefresh: true });
  // The controls use full-day aggregates, which stay valid during a filter
  // change. Keep those controls in place while the new event page loads.
  const [lastDay, setLastDay] = useState(null);
  useEffect(() => { if (meta) setLastDay(meta); }, [meta]);
  const day = meta?.urlDate === urlDate ? meta : lastDay?.urlDate === urlDate ? lastDay : null;
  const events = useMemo(() => items.toReversed(), [items]);

  const [reloadKey, setReloadKey] = useState(0);
  const handleImport = () => {
    setReloadKey((key) => key + 1);
    void refreshFirst();
  };
  // The bulk-backfill importers are one-time setup affordances, so they stay
  // behind a collapsed disclosure instead of outranking the day's activity
  // (#3789). The empty-day state offers the same toggle for discoverability.
  // They stay MOUNTED (hidden) rather than conditionally rendered, so collapsing
  // the disclosure mid-upload can't discard a picked file, a preview, or an
  // in-flight import's result.
  const [showImports, setShowImports] = useState(false);
  const importsRef = useRef(null);
  // The disclosure opens above the day's content, so the empty-state shortcut
  // (which sits below it) scrolls the panels into view — otherwise it expands
  // off-screen and looks like nothing happened.
  const scrollToImportsRef = useRef(false);
  // `nearest` scrolls the minimum needed, so the date controls just above stay
  // on screen instead of being pushed off by a top-aligned scroll.
  const scrollToImports = () => importsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  const revealImports = () => {
    if (showImports) return scrollToImports();
    scrollToImportsRef.current = true;
    setShowImports(true);
  };
  useEffect(() => {
    if (!showImports || !scrollToImportsRef.current) return;
    scrollToImportsRef.current = false;
    scrollToImports();
  }, [showImports]);

  // Until a response supplies the authoritative date and today, use the
  // explicit route date or browser local day to render the date controls.
  // The field's `max` must not change while another day loads: Chrome then drops a half-typed date.
  const today = (day ?? lastDay)?.today || localDateKey();
  const date = day?.date || urlDate || today;
  // Only today's view can gain newly synced events; other days are history.
  // Merge rather than replace so a user's "Load earlier events" pages survive a sync;
  // reconnect and tab-show catch up on events missed while away.
  const refreshToday = () => { if (date === today) void mergeFirst(); };
  useSocketEvent('timeline:changed', refreshToday, { reconcile: refreshToday });
  const goto = (target, options) => {
    const query = searchParams.toString();
    navigate(`${target === today ? '/timeline' : `/timeline/${target}`}${query ? `?${query}` : ''}`, options);
  };

  const counts = day?.counts || { total: 0, bySource: {} };
  const sourceOptions = [...new Set([...Object.keys(counts.bySource), ...sources])];

  const dayLabel = useMemo(() => {
    const [y, m, d] = date.split('-').map(Number);
    return formatWeekdayDate(new Date(y, m - 1, d), { year: true });
  }, [date]);

  return (
    <div className="flex flex-col h-full min-h-0">
      <PageHeader
        icon={CalendarClock}
        title="Timeline"
        subtitle="Your unified activity across messages, calendar, and more."
      />

      <div className="flex-1 overflow-auto p-3 sm:p-4">
        <div className="mx-auto flex max-w-4xl flex-col gap-4">
          <TimelineSearch reloadKey={reloadKey} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => goto(shiftISODate(date, -1))}
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded border border-port-border bg-port-card p-2 hover:border-port-accent"
                aria-label="Previous day"
              >
                <ChevronLeft size={16} />
              </button>
              <UrlDateInput
                value={date}
                max={today}
                onCommit={(value) => value && goto(value, { replace: true })}
                className="rounded border border-port-border bg-port-card px-2 py-1.5 text-sm text-gray-100"
                aria-label="Select day"
              />
              <button
                type="button"
                onClick={() => goto(shiftISODate(date, 1))}
                disabled={date >= today}
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded border border-port-border bg-port-card p-2 hover:border-port-accent disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="Next day"
              >
                <ChevronRight size={16} />
              </button>
              {date !== today && (
                <button
                  type="button"
                  onClick={() => goto(today)}
                  className="rounded border border-port-border bg-port-card px-3 py-1.5 text-sm hover:border-port-accent"
                >
                  Today
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-gray-400">{dayLabel}</span>
              <button
                type="button"
                onClick={() => setShowImports((v) => !v)}
                aria-expanded={showImports}
                aria-controls="timeline-import-panels"
                className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-2.5 py-1.5 text-xs text-gray-400 hover:border-port-accent hover:text-gray-200"
              >
                <Download size={14} />
                Import history ({IMPORT_SOURCE_COUNT})
              </button>
            </div>
          </div>

          {/* `hidden` (the attribute, on a wrapper carrying no display class of its
              own) keeps the panels mounted while collapsed — a Tailwind `hidden`
              class on the grid itself would fight the grid display utility. */}
          <div id="timeline-import-panels" ref={importsRef} hidden={!showImports}>
            <TimelineImportPanels reloadKey={reloadKey} onImported={handleImport} />
          </div>

          <Histogram histogram={day?.histogram || EMPTY_HISTOGRAM} hour={hour}
            onSelect={(selected) => updateFilters(sources, hour === selected ? null : selected)} />

          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
            <span className="rounded bg-port-card px-2 py-1 border border-port-border">{formatCount(counts.total)} events</span>
            {sourceOptions.map((source) => (
              <button key={source} type="button" aria-pressed={sources.includes(source)}
                onClick={() => toggleSource(source)}
                className="min-h-8 rounded bg-port-card px-2 py-1 border border-port-border hover:border-port-accent aria-pressed:border-port-accent aria-pressed:text-port-accent">
                {source}: {formatCount(Object.hasOwn(counts.bySource, source) ? counts.bySource[source] : 0)}
              </button>
            ))}
            {filtered && (
              <button type="button" onClick={() => updateFilters([], null)}
                className="min-h-8 rounded border border-port-border px-2 py-1 hover:border-port-accent">
                Clear filters
              </button>
            )}
          </div>

          {error && <LoadFailedState
            title={loaded ? 'Could not update timeline events' : 'Could not load the timeline'}
            onRetry={loadMore}
          />}
          {!loaded && !error ? (
            <PageSkeleton header="none" label="Loading timeline" cards={4} sidebar={false} />
          ) : loaded && events.length === 0 && filtered ? (
            <div className="rounded border border-dashed border-port-border py-12 text-center text-gray-500">
              No activity matches these filters.
            </div>
          ) : loaded && events.length === 0 ? (
            <div className="rounded border border-dashed border-port-border py-12 text-center text-gray-500">
              No recorded activity on this day.
              <div className="mt-1 text-xs">Activity populates as your message and calendar accounts sync.</div>
              <div>
                <button
                  type="button"
                  onClick={revealImports}
                  aria-expanded={showImports}
                  aria-controls="timeline-import-panels"
                  className="mt-3 inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent hover:text-gray-100"
                >
                  <Download size={14} />
                  Backfill from an export
                </button>
              </div>
            </div>
          ) : loaded && (
            <div className="flex flex-col gap-2 pb-6">
              {hasMore && !error && (
                <button type="button" disabled={loading} onClick={loadMore}
                  className="self-start rounded border border-port-border bg-port-card px-3 py-2 text-sm hover:border-port-accent disabled:opacity-40">
                  {loading ? 'Loading earlier events…' : 'Load earlier events'}
                </button>
              )}
              {events.map((event) => <TimelineEventRow key={event.id} event={event} timezone={day?.timezone} />)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
