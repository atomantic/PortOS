import { useState, useEffect, useCallback, useMemo } from 'react';
import { Check, X, ChevronLeft, ChevronRight, Clock, Target, AlertTriangle, CalendarDays, Pencil } from '../icons';
import toast from '../ui/Toast';
import { getDailyReview, confirmDailyReviewEvent } from '../../services/apiCalendar.js';
import { formatCount, formatDurationMin, formatTimeOfDay, localDateKey } from '../../lib/formatters';
import BrailleSpinner from '../BrailleSpinner';
import EmptyState from '../EmptyState';
import UrlDateInput from '../ui/UrlDateInput';
import { calendarDateFromParam, eventMinutesOnDay } from './calendarUtils';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import useUrlParams from '../../hooks/useUrlParams';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { isGoogleEvent } from '../../lib/aiPrivate';

const PAGE_SIZE = 200;
const EMPTY_EDIT_FORM = { durationMinutes: '', note: '', goalId: '' };

const reviewEventId = event => event.id || event.externalId;

export default function ReviewTab({ accounts = [] }) {
  const [searchParams, updateParams] = useUrlParams();
  const dateParam = searchParams.get('reviewDate');
  const dateObj = useMemo(() => calendarDateFromParam(dateParam), [dateParam]);
  const date = localDateKey(dateObj);
  const [confirming, setConfirming] = useState(null);
  const [editingEvent, setEditingEvent] = useState(null);
  const [editForm, setEditForm] = useState(EMPTY_EDIT_FORM);
  // The event whose answer was changed last: the keyboard returns to its Change button.
  const [changedId, setChangedId] = useState(null);

  useEffect(() => {
    setEditingEvent(null);
    setEditForm(EMPTY_EDIT_FORM);
    setChangedId(null);
  }, [date]);

  // The server pages the day's events but summarizes the whole day on every
  // page, so each page's response replaces `meta` while rows accumulate.
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor ?? 0;
    const data = await getDailyReview(date, { limit: PAGE_SIZE, offset }, { signal, silent: true });
    const nextOffset = data?.nextOffset ?? null;
    if (!Array.isArray(data?.events) || !Number.isSafeInteger(data.total) || data.total < 0
      || data.events.length > PAGE_SIZE || !data.summary
      || (nextOffset !== null && (!Number.isSafeInteger(nextOffset) || nextOffset <= offset))) {
      throw new Error('Calendar returned an incomplete review page');
    }
    return {
      items: data.events.map((event, index) => ({ id: reviewEventId(event) ?? `${offset}:${index}`, event })),
      total: data.total,
      meta: { ...data, date, events: undefined },
      nextCursor: nextOffset,
    };
  }, [date]);
  const { items, meta, loaded, loading: pageLoading, error, hasMore, loadMore, refreshFirst } = usePagedCollection(fetchPage);

  // Review needs the whole day before "to review" is trustworthy; stop on
  // failure and let Retry resume from the same cursor without losing rows.
  useEffect(() => {
    if (loaded && hasMore && !pageLoading && !error) loadMore();
  }, [loaded, hasMore, pageLoading, error, loadMore]);

  // A superseded day's rows can render for one commit before the hook resets.
  const review = meta?.date === date ? meta : null;
  const events = useMemo(() => (review ? items.map(item => item.event) : []), [review, items]);
  const loading = !error && !(loaded && review);
  const complete = loaded && !hasMore && !error;

  const changeDate = (delta) => {
    const d = new Date(dateObj);
    d.setDate(d.getDate() + delta);
    updateParams({ reviewDate: localDateKey(d) });
  };

  // `saved` is the answer that is being changed.
  const openForm = (event, saved) => {
    setEditingEvent({ id: reviewEventId(event) });
    setEditForm(saved?.happened ? {
      durationMinutes: saved.durationMinutes || '',
      note: saved.note || '',
      goalId: event.matchingGoals?.some(({ goalId }) => goalId === saved.goalId) ? saved.goalId : ''
    } : {
      // An event across midnight is reviewed on both days, so each day logs its own part.
      durationMinutes: (!event.isAllDay && event.startTime && event.endTime && eventMinutesOnDay(event, dateObj)) || '',
      note: event.title || '',
      goalId: event.matchingGoals?.[0]?.goalId || ''
    });
  };

  const handleConfirm = async (event, happened) => {
    const eventId = reviewEventId(event);
    const isEditing = editingEvent?.id === eventId;
    if (!isEditing) setChangedId(null);

    if (happened && event.matchingGoals?.length > 0 && !isEditing) {
      openForm(event);
      return;
    }

    setConfirming(eventId);
    const data = { eventId, happened };
    if (happened && isEditing && event.matchingGoals?.length > 0) {
      data.goalId = editForm.goalId || undefined;
      data.durationMinutes = editForm.durationMinutes ? parseInt(editForm.durationMinutes, 10) : undefined;
      data.note = editForm.note || undefined;
    }

    const result = await confirmDailyReviewEvent(date, data).catch(() => null);
    setConfirming(current => current === eventId ? null : current);
    // A failed save keeps the form open with what was typed.
    if (!result) return;
    if (isEditing) {
      setEditingEvent(current => current === editingEvent ? null : current);
    }
    if (result.progressEntry) {
      toast.success('Event confirmed & progress logged');
    } else {
      toast.success(happened ? 'Event confirmed' : 'Event skipped');
    }
    refreshFirst();
  };

  const sorted = [...events].sort((a, b) => {
    if (a.isAllDay && !b.isAllDay) return -1;
    if (!a.isAllDay && b.isAllDay) return 1;
    return (a.startTime || '').localeCompare(b.startTime || '');
  });
  // The response's day-wide map is fresher than a row loaded on an earlier page.
  const confirmationOf = event => review?.confirmations?.[reviewEventId(event)] ?? event.confirmation;
  // After an answer the keyboard goes on to the next event that still needs one.
  const next = editingEvent || changedId ? null : sorted.find(event => typeof confirmationOf(event)?.happened !== 'boolean');
  const nextEventId = next && reviewEventId(next);
  const reviewRef = useSwapFocus(`${nextEventId} ${review?.summary.unreviewed} ${editingEvent?.id}`);

  const isToday = date === localDateKey(new Date());
  const isSyncStale = review?.lastSyncAt
    ? (Date.now() - new Date(review.lastSyncAt).getTime()) > 12 * 60 * 60 * 1000
    : true;

  return (
    <div className="space-y-4 max-w-3xl">
      {/* Date Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <button aria-label="Previous" onClick={() => changeDate(-1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-card text-gray-400 hover:text-white">
            <ChevronLeft size={18} />
          </button>
          <UrlDateInput
            value={date}
            onCommit={value => updateParams({ reviewDate: value ? localDateKey(calendarDateFromParam(value)) : null }, { replace: true })}
            aria-label="Review date"
            className="bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white focus:outline-hidden focus:border-port-accent"
          />
          <button aria-label="Next" onClick={() => changeDate(1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-card text-gray-400 hover:text-white">
            <ChevronRight size={18} />
          </button>
          {!isToday && (
            <button
              onClick={() => updateParams({ reviewDate: null })}
              className="port-studio-btn port-btn-tint pointer-coarse:min-h-11 px-2 py-1 text-xs rounded"
            >
              Today
            </button>
          )}
        </div>
        {!loading && isSyncStale && (
          <div className="flex items-center gap-1.5 text-xs text-port-warning">
            <AlertTriangle size={14} />
            <span>{review?.lastSyncAt ? 'Sync data may be stale' : 'No sync data'}</span>
          </div>
        )}
      </div>

      {/* Summary */}
      {review && !loading && (
        <div className="flex flex-wrap gap-2 sm:gap-4 text-xs">
          <span className="text-gray-500">{formatCount(review.summary.totalEvents)} events</span>
          {review.summary.confirmed > 0 && (
            <span className="text-port-success">{formatCount(review.summary.confirmed)} confirmed</span>
          )}
          {review.summary.skipped > 0 && (
            <span className="text-gray-500">{formatCount(review.summary.skipped)} skipped</span>
          )}
          {review.summary.unreviewed > 0 && (
            <span className="text-port-accent">{formatCount(review.summary.unreviewed)} to review</span>
          )}
          {review.progressEntries?.length > 0 && (
            <span className="text-port-accent">
              {review.progressEntries.reduce((sum, e) => sum + (e.durationMinutes || 0), 0)}min logged
            </span>
          )}
        </div>
      )}

      {/* The date controls stay live while a day loads so a slow day can be abandoned. */}
      {loading && (
        <div className="flex items-center justify-center py-12">
          <BrailleSpinner text="Loading" />
        </div>
      )}

      {/* Events */}
      {!loading && !complete && (
        <div role={error ? 'alert' : 'status'} className="flex flex-wrap items-center gap-3 rounded border border-port-border bg-port-card p-3 text-sm text-gray-400">
          <p>{error
            ? (review
              ? `Showing ${formatCount(events.length)} of ${formatCount(review.total)} events. The rest could not be loaded, so the review is incomplete.`
              : 'The daily review could not be loaded.')
            : `Loading events… showing ${formatCount(events.length)} of ${formatCount(review.total)}.`}</p>
          {error && (
            <button type="button" onClick={loadMore} className="min-h-[44px] rounded px-3 py-2 text-port-accent hover:bg-port-border">
              Retry
            </button>
          )}
        </div>
      )}

      {loading ? null : (!events.length) ? (
        !complete ? null : accounts.length === 0 ? (
          <EmptyState
            icon={CalendarDays}
            title="No calendar connected"
            message="Connect a calendar account to review your events."
            actionTo="/calendar/config"
            actionLabel="Add a calendar account"
          />
        ) : (
          <div className="text-center py-12 text-gray-500">
            <p>No events for this date</p>
          </div>
        )
      ) : (
        <div ref={nextEventId || editingEvent || changedId ? undefined : reviewRef} role="group" aria-label="Events of the day" className="space-y-2">
          {sorted.map(event => {
              const eventId = reviewEventId(event);
              const confirmation = confirmationOf(event);
              const isConfirmed = confirmation?.happened === true;
              const isSkipped = confirmation?.happened === false;
              const isReviewed = isConfirmed || isSkipped;
              const isEditing = editingEvent?.id === eventId;
              const hasGoals = event.matchingGoals?.length > 0;

              return (
                <div
                  key={eventId}
                  data-ai-private={isGoogleEvent(event) || undefined}
                  className={`p-3 rounded-lg border transition-colors ${
                    isConfirmed
                      ? 'bg-port-success/5 border-port-success/30'
                      : isSkipped
                        ? 'bg-port-bg border-port-border'
                        : 'bg-port-card border-port-border'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      {event.subcalendarColor && (
                        <div
                          className="w-2 h-2 rounded-full mt-1.5 shrink-0"
                          style={{ backgroundColor: event.subcalendarColor }}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className={`min-w-0 break-words text-sm font-medium ${isSkipped ? 'line-through text-gray-500' : 'text-white'}`}>
                            {event.title}
                          </span>
                          {event.matchingGoals?.length > 0 && (
                            <Target size={12} className="text-port-accent shrink-0" />
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 mt-0.5">
                          {event.isAllDay ? (
                            <span>All day</span>
                          ) : (
                            <span>{formatTimeOfDay(event.startTime)} - {formatTimeOfDay(event.endTime)}</span>
                          )}
                          {event.subcalendarName && (
                            <span>· {event.subcalendarName}</span>
                          )}
                          {event.source && event.source !== 'google-calendar' && (
                            <span>· {event.source}</span>
                          )}
                        </div>
                        {event.location && (
                          <div className="text-xs text-gray-600 mt-0.5">{event.location}</div>
                        )}
                        {event.matchingGoals?.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {event.matchingGoals.map(mg => (
                              <span key={mg.goalId} className="text-xs px-1.5 py-0.5 rounded bg-port-accent/10 text-port-accent">
                                {mg.goalTitle}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {!isReviewed && !isEditing && (
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          ref={eventId === nextEventId ? reviewRef : undefined}
                          onClick={() => handleConfirm(event, true)}
                          disabled={confirming === eventId}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-port-success/20 text-gray-500 hover:text-port-success transition-colors"
                          title="Confirm - it happened" aria-label={`Confirm ${event.title} happened`}
                        >
                          <Check size={16} />
                        </button>
                        <button
                          onClick={() => handleConfirm(event, false)}
                          disabled={confirming === eventId}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded hover:bg-red-500/20 text-gray-500 hover:text-red-400 transition-colors"
                          title="Skip - didn't happen" aria-label={`Skip ${event.title}, it didn't happen`}
                        >
                          <X size={16} />
                        </button>
                      </div>
                    )}

                    {isReviewed && (
                      <div className={`flex shrink-0 flex-col items-end gap-1 text-xs sm:flex-row sm:items-center sm:gap-2 ${isConfirmed ? 'text-port-success' : 'text-port-text-muted'}`}>
                        <span className="flex items-center gap-1">
                          {isConfirmed ? <Check size={16} aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
                          {isConfirmed ? 'Happened' : 'Skipped'}
                        </span>
                        {!isEditing && (
                          <button
                            ref={!editingEvent && eventId === changedId ? reviewRef : undefined}
                            onClick={() => { setChangedId(eventId); openForm(event, confirmation); }}
                            disabled={confirming === eventId}
                            aria-label={`Change the answer for ${event.title}`}
                            className="port-studio-btn pointer-coarse:min-h-11 inline-flex items-center gap-1 px-2 py-1 text-xs"
                          >
                            <Pencil size={12} aria-hidden="true" />
                            Change
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Goal progress for goal-linked events, and the way to change an answer */}
                  {isEditing && (
                    <div ref={reviewRef} role="group" aria-label={hasGoals ? `Log progress for ${event.title}` : `Change the answer for ${event.title}`} className="mt-2 pt-2 border-t border-port-border space-y-2">
                      {hasGoals && (<>
                        <div className="text-xs text-gray-400">Log progress for this event:</div>
                        <div className="flex flex-wrap gap-2">
                          <select
                            aria-label="Goal"
                            value={editForm.goalId}
                            onChange={e => setEditForm(f => ({ ...f, goalId: e.target.value }))}
                            className="flex-1 min-w-0 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
                          >
                            <option value="">No goal</option>
                            {event.matchingGoals.map(mg => (
                              <option key={mg.goalId} value={mg.goalId}>{mg.goalTitle}</option>
                            ))}
                          </select>
                          <div className="flex items-center gap-1 shrink-0">
                            <Clock size={12} className="text-gray-500" />
                            <input
                              type="number"
                              value={editForm.durationMinutes}
                              onChange={e => setEditForm(f => ({ ...f, durationMinutes: e.target.value }))}
                              placeholder="min"
                              aria-label="Duration in minutes"
                              min="1"
                              max="1440"
                              className="w-16 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
                            />
                          </div>
                        </div>
                        <input
                          type="text"
                          value={editForm.note}
                          onChange={e => setEditForm(f => ({ ...f, note: e.target.value }))}
                          placeholder="Note (optional)"
                          aria-label="Note"
                          className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
                        />
                      </>)}
                      <div className="flex gap-1.5">
                        <button
                          onClick={() => handleConfirm(event, true)}
                          disabled={confirming === eventId}
                          className="pointer-coarse:min-h-11 inline-flex items-center px-2.5 py-1 text-xs rounded bg-port-success/20 text-port-success hover:bg-port-success/30"
                        >
                          Confirm
                        </button>
                        {isConfirmed && (
                          <button
                            onClick={() => handleConfirm(event, false)}
                            disabled={confirming === eventId}
                            className="port-studio-btn pointer-coarse:min-h-11 inline-flex items-center px-2.5 py-1 text-xs"
                          >
                            Skip
                          </button>
                        )}
                        <button
                          onClick={() => { setEditingEvent(null); }}
                          className="pointer-coarse:min-h-11 inline-flex items-center px-2.5 py-1 text-xs rounded bg-port-border text-gray-400"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
        </div>
      )}

      {/* Progress Entries */}
      {!loading && review?.progressEntries?.length > 0 && (
        <div>
          <h3 className="text-sm font-medium text-gray-400 mb-2">Progress Logged Today</h3>
          <div className="space-y-1">
            {review.progressEntries.map(entry => (
              <div key={entry.id} className="flex items-center gap-2 text-xs py-1">
                <Target size={12} className="text-port-accent shrink-0" />
                <span className="text-gray-400">{entry.goalTitle}</span>
                <span className="text-gray-300">{entry.note}</span>
                {entry.durationMinutes && (
                  <span className="text-gray-500 flex items-center gap-0.5">
                    <Clock size={10} />
                    {formatDurationMin(entry.durationMinutes)}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
