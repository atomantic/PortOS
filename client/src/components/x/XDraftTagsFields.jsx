import { useId } from 'react';

const fieldClass = 'w-full rounded border border-port-border bg-port-bg px-3 py-1.5 text-sm text-white';

export const emptyDraftTags = { pillar: '', format: '', hookType: '' };

export const tagsFromDraft = (draft) => ({
  pillar: draft?.pillar || '',
  format: draft?.format || '',
  hookType: draft?.hookType || '',
});

export const draftTagsEqual = (left, right) => (
  (left?.pillar || '').trim() === (right?.pillar || '').trim()
  && (left?.format || '').trim() === (right?.format || '').trim()
  && (left?.hookType || '').trim() === (right?.hookType || '').trim()
);

export function XDraftTagBadges({ pillar, format, hookType, className = '' }) {
  const items = [
    pillar && { key: 'pillar', label: 'Pillar', value: pillar },
    format && { key: 'format', label: 'Format', value: format },
    hookType && { key: 'hook', label: 'Hook', value: hookType },
  ].filter(Boolean);
  if (!items.length) return null;
  return (
    <div className={`flex flex-wrap gap-1.5 ${className}`.trim()}>
      {items.map((item) => (
        <span key={item.key} className="inline-flex items-center gap-1 rounded border border-port-border bg-port-bg px-2 py-0.5 text-xs text-gray-300">
          <span className="text-gray-500">{item.label}:</span> {item.value}
        </span>
      ))}
    </div>
  );
}

export default function XDraftTagsFields({ value, onChange, suggestions = {}, disabled = false }) {
  const baseId = useId();
  const update = (key, next) => onChange({ ...value, [key]: next });
  const fields = [
    { key: 'pillar', label: 'Pillar (optional)', placeholder: 'e.g. build-in-public', list: suggestions.pillars || [] },
    { key: 'format', label: 'Format (optional)', placeholder: 'e.g. thread, demo, observation', list: suggestions.formats || [] },
    { key: 'hookType', label: 'Hook type (optional)', placeholder: 'e.g. contrarian, metric, story', list: suggestions.hookTypes || [] },
  ];

  return (
    <div className="grid gap-2 sm:grid-cols-3">
      {fields.map((field) => {
        const inputId = `${baseId}-${field.key}`;
        const listId = field.list.length ? `${baseId}-${field.key}-list` : undefined;
        return (
          <div key={field.key} className="min-w-0">
            <label htmlFor={inputId} className="mb-1 block text-xs text-gray-400">{field.label}</label>
            <input
              id={inputId}
              type="text"
              maxLength={80}
              list={listId}
              disabled={disabled}
              placeholder={field.placeholder}
              className={fieldClass}
              value={value[field.key] || ''}
              onChange={(event) => update(field.key, event.target.value)}
            />
            {listId && (
              <datalist id={listId}>
                {field.list.map((option) => <option key={option} value={option} />)}
              </datalist>
            )}
          </div>
        );
      })}
    </div>
  );
}
