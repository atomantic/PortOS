import useFieldDraft from '../../../../hooks/useFieldDraft';
import { ISSUE_AUTHOR_FILTER_OPTIONS, ISSUE_MIN_AGE_DEFAULT, ISSUE_MIN_AGE_OPTIONS } from '../../constants';
import TaskOverrides from './TaskOverrides';

const splitList = (text) => text.split(',').map((s) => s.trim()).filter(Boolean);

// `onMetadataChange(field, value)` writes one taskMetadata key through the
// parent's in-flight-save lock, so every control here gates Run Now and Esc.
export default function IssueFilterSection({ taskType, config, updating, activeCount, onMetadataChange }) {
  // Comma-separated free text, committed as an array on blur.
  const excludeLabelsDraft = useFieldDraft(
    (config.taskMetadata?.issueExcludeLabels || []).join(', '),
    (next) => onMetadataChange('issueExcludeLabels', splitList(next))
  );

  return (
    <TaskOverrides label="Issue filters" activeCount={activeCount}>
      <div>
        <label htmlFor={`issue-author-filter-${taskType}`} className="text-sm text-gray-400 block mb-2">Issue Author Filter</label>
        <select
          id={`issue-author-filter-${taskType}`}
          value={config.taskMetadata?.issueAuthorFilter || 'self'}
          onChange={(e) => onMetadataChange('issueAuthorFilter', e.target.value)}
          disabled={updating}
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm"
        >
          {ISSUE_AUTHOR_FILTER_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <p className="text-xs text-gray-500 mt-1">
          {ISSUE_AUTHOR_FILTER_OPTIONS.find(o => o.value === (config.taskMetadata?.issueAuthorFilter || 'self'))?.description}.
          {' '}This is the global default — individual apps can override it below.
        </p>
      </div>

      <div>
        <label htmlFor={`issue-exclude-labels-${taskType}`} className="text-sm text-gray-400 block mb-2">Leave issues with these labels for humans</label>
        <input
          id={`issue-exclude-labels-${taskType}`}
          type="text"
          value={excludeLabelsDraft.value}
          onChange={excludeLabelsDraft.onChange}
          onBlur={excludeLabelsDraft.onBlur}
          disabled={updating}
          placeholder="good first issue, help wanted"
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm"
        />
        <p className="text-xs text-gray-500 mt-1">
          Comma-separated labels. An issue carrying any of these is skipped by autonomous claiming, on top of the fixed <code>in-progress</code>/<code>blocked</code>/<code>needs-input</code>/<code>future</code>/<code>wontfix</code>/<code>question</code>/<code>discussion</code> set.
          {' '}This is the global default — individual apps can override it below.
        </p>
      </div>

      <div>
        <label htmlFor={`issue-min-age-${taskType}`} className="text-sm text-gray-400 block mb-2">New-issue grace</label>
        <select
          id={`issue-min-age-${taskType}`}
          value={config.taskMetadata?.issueMinAgeMinutes ?? ISSUE_MIN_AGE_DEFAULT}
          onChange={(e) => onMetadataChange('issueMinAgeMinutes', Number(e.target.value))}
          disabled={updating}
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm"
        >
          {ISSUE_MIN_AGE_OPTIONS.map(minutes => (
            <option key={minutes} value={minutes}>{minutes === 0 ? 'Off' : `${minutes} minutes`}</option>
          ))}
        </select>
        <p className="text-xs text-gray-500 mt-1">
          Autonomous claiming skips issues newer than this, so it never takes an issue the agent that just filed it is about to claim. A picked issue is claimed right away.
        </p>
      </div>
    </TaskOverrides>
  );
}
