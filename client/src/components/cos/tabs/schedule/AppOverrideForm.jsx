import { useId, useState } from 'react';
import CronInput from '../../../CronInput';
import ToggleSwitch from '../../../ToggleSwitch';
import InfoTooltip from '../../../ui/InfoTooltip';
import { Pencil } from '../../../icons';
import useFieldDraft, { REFUSED, refuseFailed } from '../../../../hooks/useFieldDraft';
import { DEFAULT_CRON, describeCron, isCronExpression } from '../../../../lib/cronHelpers';
import AppProviderPin from '../../AppProviderPin';
import { ISSUE_AUTHOR_FILTER_TASK_TYPES } from '../../constants';
import { agentToggleFields, defaultScheduleLabel } from './appOverrideFields';

const CONTROL_CLASS = 'min-h-10 pointer-coarse:min-h-11 rounded-lg border bg-port-bg px-3 text-sm text-port-text';
const NAME_CLASS = 'flex items-center self-start text-sm text-port-text-muted @md/app-options:min-h-10';
const borderClass = (changed) => (changed ? 'border-port-accent' : 'border-port-border');
const splitLabels = (text) => text.split(',').map((label) => label.trim()).filter(Boolean);

// One setting: its full name on the left, its control on the right. A narrow list puts the name above.
function SettingRow({ label, htmlFor, children }) {
  return (
    <div className="grid gap-1 @md/app-options:grid-cols-[10rem_minmax(0,1fr)] @md/app-options:gap-3">
      {htmlFor ? <label htmlFor={htmlFor} className={NAME_CLASS}>{label}</label> : <div className={NAME_CLASS}>{label}</div>}
      <div className="flex min-w-0 flex-wrap items-center gap-2 @md/app-options:min-h-10">{children}</div>
    </div>
  );
}

// A setting picked from a list. `children` are the controls that one of its choices opens.
function SelectSetting({ label, value, defaultLabel, options, onChange, children }) {
  const id = useId();
  return (
    <SettingRow label={label} htmlFor={id}>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={`w-full ${CONTROL_CLASS} ${borderClass(value !== '')}`}>
        <option value="">Default ({defaultLabel})</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      {children}
    </SettingRow>
  );
}

const SCHEDULE_CHOICES = [{ value: 'on-demand', label: 'On demand' }, { value: 'cron', label: 'Own schedule' }];

function ScheduleField({ config, interval, onSave }) {
  const [editing, setEditing] = useState(false);
  const hasCron = isCronExpression(interval);
  const saveInterval = (next) => { setEditing(false); onSave(next); };
  return (
    <SelectSetting
      label="Schedule"
      value={editing || hasCron ? 'cron' : interval || ''}
      defaultLabel={defaultScheduleLabel(config)}
      options={SCHEDULE_CHOICES}
      onChange={(next) => (next === 'cron' ? setEditing(true) : saveInterval(next || null))}
    >
      {editing ? (
        <CronInput value={hasCron ? interval : DEFAULT_CRON} onSave={saveInterval} onCancel={() => setEditing(false)} />
      ) : hasCron && (
        <button type="button" onClick={() => setEditing(true)} title={`Change schedule (${interval})`}
          className={`inline-flex items-center gap-2 hover:border-port-accent ${CONTROL_CLASS} border-port-border`}>
          {describeCron(interval)}
          <Pencil size={14} aria-hidden="true" className="text-port-text-muted" />
        </button>
      )}
    </SelectSetting>
  );
}

const LABEL_CHOICES = [{ value: 'none', label: 'No labels' }, { value: 'custom', label: 'Own list' }];

// `own` is undefined while the app follows the global list. An empty list is a choice of
// its own: this app claims issues with any label.
function SkippedLabelsField({ own, globalList, onSave }) {
  const [listing, setListing] = useState(false);
  const [emptyPrompt, setEmptyPrompt] = useState(false);
  const emptyPromptId = useId();
  const draft = useFieldDraft((own || []).join(', '), (next) => {
    const labels = splitLabels(next);
    if (labels.length === 0) {
      setEmptyPrompt(true);
      return REFUSED;
    }
    setEmptyPrompt(false);
    return refuseFailed(onSave(labels));
  });
  const choice = listing || own?.length ? 'custom' : own ? 'none' : '';
  const choose = (next) => {
    draft.reset();
    setEmptyPrompt(false);
    setListing(next === 'custom');
    // The list itself is saved when the field is left, so opening it changes nothing yet.
    if (next === 'none') onSave([]);
    else if (next === '' && own) onSave('');
  };
  return (
    <SelectSetting label="Labels to skip" value={choice} defaultLabel={globalList?.join(', ') || 'none'} options={LABEL_CHOICES} onChange={choose}>
      {choice === 'custom' && (
        <>
          <input
            type="text"
            aria-label="Own list of labels to skip"
            aria-describedby={emptyPrompt ? emptyPromptId : undefined}
            value={draft.value}
            onChange={(event) => {
              if (emptyPrompt && splitLabels(event.target.value).length > 0) setEmptyPrompt(false);
              draft.onChange(event);
            }}
            onBlur={() => {
              if (splitLabels(draft.value).length === 0) setEmptyPrompt(true);
              draft.onBlur();
            }}
            placeholder="good first issue, help wanted"
            className={`w-full ${CONTROL_CLASS} ${borderClass(own?.length)}`}
          />
          {emptyPrompt && (
            <p id={emptyPromptId} className="w-full text-xs text-port-warning">
              Enter one or more comma-separated labels, or choose No labels or Default above.
            </p>
          )}
        </>
      )}
      <p className="text-xs text-port-text-muted">Issues labeled in-progress are always skipped.</p>
    </SelectSetting>
  );
}

/** Every setting one app can change for a scheduled task. Mounted only while the app's row is open. */
export default function AppOverrideForm({ app, taskType, config, override, options, selectFields, managedNote, inheritedProviderText, providers, providersLoaded, onPatch, onMetadata, onToggle }) {
  return (
    <div className="space-y-3">
      <ScheduleField config={config} interval={override?.interval || null} onSave={(interval) => onPatch({ interval })} />
      <SettingRow label="AI provider">
        <div className="w-full">
          <AppProviderPin
            providers={providers}
            loading={!providersLoaded}
            providerId={override?.providerId}
            model={override?.model}
            onChange={onPatch}
            label={`Provider for ${app.name}`}
            inheritLabel={`Default (${inheritedProviderText})`}
            compact
          />
        </div>
      </SettingRow>
      {selectFields.map(({ field, label, value, defaultLabel, options: choices }) => (
        <SelectSetting
          key={field}
          label={label}
          value={value}
          defaultLabel={defaultLabel}
          options={choices}
          // The server drops a count that arrives as text, so send the option's own value.
          onChange={(next) => onMetadata(field, choices.find((choice) => String(choice.value) === next)?.value ?? '')}
        />
      ))}
      {ISSUE_AUTHOR_FILTER_TASK_TYPES.has(taskType) && (
        <SkippedLabelsField
          own={override?.taskMetadata?.issueExcludeLabels}
          globalList={config.taskMetadata?.issueExcludeLabels}
          onSave={(value) => onMetadata('issueExcludeLabels', value)}
        />
      )}
      {agentToggleFields(config, options).map(({ field, label, description }) => {
        const { on, own, state } = options[field];
        return (
          <SettingRow
            key={field}
            label={(
              <>
                <span>{label}</span>
                {description && (
                  <InfoTooltip label={`About ${label}`} align="start">
                    {description}
                  </InfoTooltip>
                )}
              </>
            )}
          >
            <ToggleSwitch enabled={on} onChange={() => onToggle(field)} size="sm" ariaLabel={`${label}: ${state}`} />
            <span className={`text-xs ${own ? 'text-port-accent-text' : 'text-port-text-muted'}`}>{own ? 'Changed for this app' : 'Default'}</span>
          </SettingRow>
        );
      })}
      {managedNote && <p className="text-xs text-port-text-muted">{managedNote}</p>}
    </div>
  );
}
