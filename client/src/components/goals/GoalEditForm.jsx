import { useId, useRef, useState } from 'react';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { X, Target } from '../icons';
import Pill from '../ui/Pill';
import { FormField } from '../ui/FormField';
import DraftNumber from '../ui/DraftNumber';
import ListLoadError from '../ui/ListLoadError';
import { CATEGORY_CONFIG, HORIZON_OPTIONS, GOAL_TYPE_OPTIONS, MAX_TAGS, GOAL_AREA_ICONS } from './goalConstants';
import { GOAL_FEATURE_AREAS, FEATURE_AREA_IDS, getGoalFeatureAreas } from '../../lib/goalFeatureMap';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures.js';

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
// The hours that `TIME_SLOT_HOURS` in server/services/goalCalendarScheduler.js gives the three names.
const TIME_SLOTS = [['morning', 'Morning (9:00)'], ['afternoon', 'Afternoon (13:00)'], ['evening', 'Evening (18:00)']];
const DEFAULT_TIME_BLOCKS = { preferredDays: ['mon', 'wed', 'fri'], timeSlot: 'morning', sessionDurationMinutes: 60 };

export default function GoalEditForm({
  form, setForm, tagInput, setTagInput, addTag, removeTag,
  toggleFeatureArea, parentOptions, saveEdit, saving, onCancel, isDirty = false, titleRef,
  subcalendars, subcalendarsState, subcalendarsError, retrySubcalendars
}) {
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [refused, setRefused] = useState(false);
  const firstDayRef = useRef(null);
  const preferredDaysId = useId();
  const noTitle = !form.title.trim();
  const noDay = Boolean(form.timeBlockConfig) && !form.timeBlockConfig.preferredDays?.length;
  const save = () => {
    setRefused(noTitle || noDay);
    if (noTitle) titleRef?.current?.focus();
    else if (noDay) firstDayRef.current?.focus();
    else saveEdit();
  };
  const selectedAreas = form.featureAreas || [];
  const timeBlocks = form.timeBlockConfig || DEFAULT_TIME_BLOCKS;
  const changeTimeBlocks = (patch) => setForm({ ...form, timeBlockConfig: { ...timeBlocks, ...patch } });
  const atSetTime = !TIME_SLOTS.some(([slot]) => slot === timeBlocks.timeSlot);
  const blockCalendar = timeBlocks.subcalendarId || '';
  const { features, error } = useInstanceFeatures();
  // This picker writes a persistent related-pages override, so it must fail
  // closed while the shared feature list is loading or unreadable. Navigation
  // uses the hook's separate fail-open predicate, but saving a gated area while
  // participation is unknown would create a link the dashboard cannot show.
  const isFeatureAvailable = (featureId) => (
    !featureId
    || (!error
      && Array.isArray(features)
      && features.some((feature) => feature?.id === featureId && feature.enabled === true))
  );
  const isAreaEnabled = (id) => isFeatureAvailable(GOAL_FEATURE_AREAS[id]?.feature);
  // Gate the greyed category-default hint on whether any LOCALLY-KNOWN area is
  // selected — not on raw array length. A version-skewed goal can carry only
  // forward-unknown ids (from a newer peer); those render no visible button and
  // getGoalFeatureAreas filters them, so the Goal Progress links still fall back to the
  // category default. Keying on length would hide the hint in that case and lie
  // about the actual behavior (issue #2679).
  const hasKnownSelection = selectedAreas.some(id => GOAL_FEATURE_AREAS[id] && isAreaEnabled(id));
  // Category default shown (greyed) when no known override is set, so the user
  // sees which pages the goal's Goal Progress row will link to by default.
  const categoryDefaultLabels = getGoalFeatureAreas({ category: form.category }, isFeatureAvailable)
    .map(({ label }) => label);
  return (
    <div className="space-y-3">
      <FormField label="Title" error={refused && noTitle && 'A goal needs a title.'} labelClassName="text-xs text-gray-500">
        <input
          ref={titleRef}
          type="text"
          value={form.title}
          onChange={e => setForm({ ...form, title: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        />
      </FormField>
      <FormField label="Description" labelClassName="text-xs text-gray-500">
        <textarea
          value={form.description}
          onChange={e => setForm({ ...form, description: e.target.value })}
          rows={3}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white resize-none mt-1"
        />
      </FormField>
      <FormField label="Horizon" labelClassName="text-xs text-gray-500">
        <select
          value={form.horizon}
          onChange={e => setForm({ ...form, horizon: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        >
          {HORIZON_OPTIONS.map(h => <option key={h.value} value={h.value}>{h.label}</option>)}
        </select>
      </FormField>
      <FormField label="Category" labelClassName="text-xs text-gray-500">
        <select
          value={form.category}
          onChange={e => setForm({ ...form, category: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        >
          {Object.entries(CATEGORY_CONFIG).map(([k, v]) => (
            <option key={k} value={k}>{v.label}</option>
          ))}
        </select>
      </FormField>
      <FormField label="Goal Type" labelClassName="text-xs text-gray-500">
        <select
          value={form.goalType || 'standard'}
          onChange={e => setForm({ ...form, goalType: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        >
          {GOAL_TYPE_OPTIONS.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
      </FormField>
      <FormField label="Parent Goal" labelClassName="text-xs text-gray-500">
        <select
          value={form.parentId}
          onChange={e => setForm({ ...form, parentId: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        >
          <option value="">None (root)</option>
          {parentOptions.map(g => (
            <option key={g.id} value={g.id}>{g.title}</option>
          ))}
        </select>
      </FormField>
      <FormField label="Target Date" labelClassName="text-xs text-gray-500">
        <input
          type="date"
          value={form.targetDate || ''}
          onChange={e => setForm({ ...form, targetDate: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-white mt-1"
        />
      </FormField>
      <div>
        <span className="text-xs text-gray-500">Time Block Config</span>
        <div className="mt-1 space-y-2">
          <div>
            <span id={preferredDaysId} className="text-[10px] text-gray-600">Preferred days</span>
            <div role="group" aria-labelledby={preferredDaysId} className="flex flex-wrap gap-1 mt-0.5">
              {WEEKDAYS.map(day => {
                const d = day.slice(0, 3).toLowerCase();
                const days = form.timeBlockConfig?.preferredDays || [];
                const active = days.includes(d);
                return (
                  <button
                    key={d}
                    ref={day === WEEKDAYS[0] ? firstDayRef : undefined}
                    type="button"
                    aria-label={day}
                    aria-pressed={active}
                    onClick={() => {
                      changeTimeBlocks({ preferredDays: active ? days.filter(x => x !== d) : [...days, d] });
                    }}
                    className={`px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 rounded ${active ? 'bg-port-accent text-port-on-accent' : 'bg-port-bg border border-port-border text-gray-400'}`}
                  >
                    {d}
                  </button>
                );
              })}
            </div>
            {refused && noDay && (
              <p role="alert" className="mt-1 text-xs text-port-error">Choose at least one preferred day, or clear the config.</p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <div className="flex-1 min-w-32">
              <label htmlFor="goal-time-slot" className="text-[10px] text-gray-600">Time slot</label>
              <select
                id="goal-time-slot"
                value={atSetTime ? 'set-time' : timeBlocks.timeSlot}
                onChange={e => changeTimeBlocks({ timeSlot: e.target.value === 'set-time' ? '09:00' : e.target.value })}
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white mt-0.5"
              >
                {TIME_SLOTS.map(([slot, label]) => <option key={slot} value={slot}>{label}</option>)}
                <option value="set-time">At a set time</option>
              </select>
            </div>
            {atSetTime && (
              <div>
                <label htmlFor="goal-set-time" className="text-[10px] text-port-text-muted">Start time</label>
                <input
                  id="goal-set-time"
                  type="time"
                  value={timeBlocks.timeSlot}
                  onChange={e => { if (e.target.value) changeTimeBlocks({ timeSlot: e.target.value }); }}
                  className="block bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text mt-0.5"
                />
              </div>
            )}
            <div className="w-20">
              <label htmlFor="goal-session-duration" className="text-[10px] text-gray-600">Duration</label>
              <DraftNumber
                value={timeBlocks.sessionDurationMinutes || 60}
                min={15}
                max={480}
                integer
                onCommit={minutes => changeTimeBlocks({ sessionDurationMinutes: minutes })}
              >
                {(field) => (
                  <input
                    id="goal-session-duration"
                    type="number"
                    {...field}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white mt-0.5"
                  />
                )}
              </DraftNumber>
              <span className="text-[10px] text-gray-600">min</span>
            </div>
          </div>
          <div>
            <label htmlFor="goal-block-calendar" className="text-[10px] text-port-text-muted">Google calendar</label>
            <select
              id="goal-block-calendar"
              value={blockCalendar}
              onChange={e => changeTimeBlocks({ subcalendarId: e.target.value || undefined })}
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text mt-0.5"
            >
              <option value="">Main calendar</option>
              {subcalendars.map(sc => <option key={sc.calendarId} value={sc.calendarId}>{sc.name}</option>)}
              {blockCalendar && !subcalendars.some(sc => sc.calendarId === blockCalendar) && (
                <option value={blockCalendar}>{subcalendarsState === 'ready' ? 'Saved calendar (not enabled in PortOS)' : 'Saved calendar'}</option>
              )}
            </select>
            {subcalendarsState === 'error' && (
              <ListLoadError what="calendars" error={subcalendarsError} onRetry={retrySubcalendars} />
            )}
          </div>
          {form.timeBlockConfig && (
            <button
              type="button"
              onClick={() => setForm({ ...form, timeBlockConfig: null })}
              className="text-[10px] pointer-coarse:min-h-11 text-red-400 hover:text-red-300"
            >
              Clear config
            </button>
          )}
        </div>
      </div>
      <div>
        <span className="text-xs text-gray-500">Tags</span>
        <div className="flex flex-wrap gap-1 mt-1 mb-2">
          {form.tags.map(tag => (
            <Pill key={tag} tone="bare" bordered={false} className="bg-port-accent/20 text-port-accent">
              {tag}
              <button onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`} className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 hover:text-white">
                <X className="w-3 h-3" />
              </button>
            </Pill>
          ))}
        </div>
        <div className="flex gap-1">
          <input
            type="text"
            value={tagInput}
            onChange={e => setTagInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), addTag())}
            placeholder="Add tag..."
            aria-label="Add tag"
            className="flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
          />
          <button
            onClick={addTag}
            disabled={form.tags.length >= MAX_TAGS}
            className="port-studio-btn port-btn-tint px-2 py-1 text-xs rounded disabled:opacity-50"
          >
            Add
          </button>
        </div>
      </div>
      <div>
        <span id="feature-areas-label" className="text-xs text-gray-500">Related pages</span>
        <p className="text-[10px] text-gray-600 mt-0.5">
          Pin which PortOS pages the Goal Progress row links to for this goal. Leave empty to use the category default.
        </p>
        <div role="group" aria-labelledby="feature-areas-label" className="flex flex-wrap gap-1 mt-1">
          {FEATURE_AREA_IDS.filter(isAreaEnabled).map(id => {
            const area = GOAL_FEATURE_AREAS[id];
            const Icon = GOAL_AREA_ICONS[area.icon] || Target;
            const active = selectedAreas.includes(id);
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => toggleFeatureArea(id)}
                className={`flex items-center gap-1 px-1.5 py-0.5 text-[10px] pointer-coarse:min-h-11 rounded ${active ? 'bg-port-accent text-port-on-accent' : 'bg-port-bg border border-port-border text-gray-400'}`}
              >
                <Icon className="w-3 h-3" />
                {area.label}
              </button>
            );
          })}
        </div>
        {!hasKnownSelection && (
          <p className="text-[10px] text-gray-600 mt-1">
            Default ({CATEGORY_CONFIG[form.category]?.label || form.category}):{' '}
            {categoryDefaultLabels.length > 0 ? categoryDefaultLabels.join(', ') : 'none for this category'}
          </p>
        )}
      </div>
      <div className="flex gap-2">
        <button onClick={save} disabled={saving} className="port-btn port-btn-primary">
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button onClick={() => (isDirty ? setConfirmingCancel(true) : onCancel())} className="px-3 py-1.5 text-sm rounded bg-port-border text-gray-300">
          Cancel
        </button>
      </div>
      {confirmingCancel && isDirty && (
        <InlineConfirmRow
          question="Discard your unsaved goal edits?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={onCancel}
          onCancel={() => setConfirmingCancel(false)}
          autoFocus
        />
      )}
    </div>
  );
}
