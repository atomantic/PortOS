import { FormField } from '../../ui/FormField';
import { MEMORY_TYPES, MEMORY_TYPE_COLORS } from '../constants';
import MemoryTagEditor from './MemoryTagEditor';
import { getAppName, formatPercent } from '../../../lib/formatters';

const MEMORY_CATEGORIES = [
  ['other', 'Other'], ['codebase', 'Codebase'], ['workflow', 'Workflow'], ['tools', 'Tools'],
  ['architecture', 'Architecture'], ['patterns', 'Patterns'], ['conventions', 'Conventions'],
  ['preferences', 'Preferences'], ['values', 'Values'], ['system', 'System'], ['project', 'Project'],
].map(([value, label]) => ({ value, label }));

/** Type, content, summary, category, app, tag and score fields of the memory editor. */
export default function MemoryEditFields({ formData, setFormData, readOnly, apps }) {
  return (
    <>
      {/* Type */}
      <div>
        <span className="block text-sm text-gray-400 mb-2">Type</span>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Memory type">
          {MEMORY_TYPES.map(type => (
            <button
              key={type}
              type="button"
              onClick={() => setFormData({ ...formData, type })}
              aria-pressed={formData.type === type}
              className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${
                formData.type === type
                  ? MEMORY_TYPE_COLORS[type]
                  : 'border-port-border text-gray-500 hover:text-gray-300'
              }`}
            >
              {type}
            </button>
          ))}
        </div>
      </div>


      {/* Content */}
      <FormField
        label={<>Content <span className="text-port-accent">*</span></>}
        labelClassName="block text-sm text-gray-400 mb-2"
      >
        <textarea
          value={formData.content}
          onChange={e => setFormData({ ...formData, content: e.target.value })}
          placeholder="Memory content..."
          rows={5}
          className="w-full px-3 py-3 min-h-[120px] bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden resize-none"
          autoFocus={!readOnly}
        />
        {!readOnly && (
          <p className="text-xs text-gray-500 mt-1">
            Editing content will regenerate the embedding for semantic search.
          </p>
        )}
      </FormField>

      {/* Summary */}
      <FormField label="Summary (optional)" labelClassName="block text-sm text-gray-400 mb-2">
        <input
          type="text"
          value={formData.summary}
          onChange={e => setFormData({ ...formData, summary: e.target.value })}
          placeholder="Brief summary..."
          className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden"
        />
      </FormField>

      {/* Category and App */}
      <div className="flex flex-col sm:flex-row gap-3">
        <FormField label="Category" className="flex-1" labelClassName="block text-sm text-gray-400 mb-2">
          <select
            value={formData.category}
            onChange={e => setFormData({ ...formData, category: e.target.value })}
            className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden"
          >
            {MEMORY_CATEGORIES.map(({ value, label }) => (
              <option key={value} value={value}>{label}</option>
            ))}
            {!MEMORY_CATEGORIES.some(({ value }) => value === formData.category) && (
              <option value={formData.category}>{formData.category}</option>
            )}
          </select>
        </FormField>
        <FormField label="Associated App" className="flex-1" labelClassName="block text-sm text-gray-400 mb-2">
          <select
            value={formData.sourceAppId}
            onChange={e => setFormData({ ...formData, sourceAppId: e.target.value })}
            className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden"
          >
            <option value="">None (General)</option>
            {formData.sourceAppId === 'brain' && <option value="brain">Brain</option>}
            {apps?.map(app => (
              <option key={app.id} value={app.id}>{app.name}</option>
            ))}
            {formData.sourceAppId && formData.sourceAppId !== 'brain' && !apps?.some(app => app.id === formData.sourceAppId) && (
              <option value={formData.sourceAppId}>{getAppName(formData.sourceAppId, apps, formData.sourceAppId)}</option>
            )}
          </select>
        </FormField>
      </div>

      <MemoryTagEditor tags={formData.tags} onChange={tags => setFormData({ ...formData, tags })} readOnly={readOnly} />

      {/* Importance and Confidence */}
      <div className="flex flex-col sm:flex-row gap-4">
        <FormField
          label={<>Importance: {formatPercent(formData.importance * 100, { decimals: 0 })}</>}
          className="flex-1"
          labelClassName="block text-sm text-gray-400 mb-2"
        >
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={formData.importance}
            onChange={e => setFormData({ ...formData, importance: parseFloat(e.target.value) })}
            className="w-full h-8 accent-port-accent"
          />
        </FormField>
        <FormField
          label={<>Confidence: {formatPercent(formData.confidence * 100, { decimals: 0 })}</>}
          className="flex-1"
          labelClassName="block text-sm text-gray-400 mb-2"
        >
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={formData.confidence}
            onChange={e => setFormData({ ...formData, confidence: parseFloat(e.target.value) })}
            className="w-full h-8 accent-port-accent"
          />
        </FormField>
      </div>
    </>
  );
}
