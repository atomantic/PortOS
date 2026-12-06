import { useState, useEffect } from 'react';
import { X, Save, Plus, Trash2, Archive, Lock } from '../../icons';
import toast from '../../ui/Toast';
import Banner from '../../ui/Banner';
import Modal from '../../ui/Modal';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { FormField } from '../../ui/FormField';
import { getMemory, updateMemory } from '../../../services/apiMemory.js';
import useMounted from '../../../hooks/useMounted';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { MEMORY_TYPES, MEMORY_TYPE_COLORS } from '../constants';
import { getAppName, formatPercent } from '../../../lib/formatters';
import MemoryHistory from './MemoryHistory';
import MemoryRunsUsedBy from './MemoryRunsUsedBy';
import { normalizeMemoryType } from '../../../lib/legacyMemoryType';
import { isPersistentMindPrivateMemory } from '../../../../../server/lib/persistent/persistentMindOwnership.js';

const MEMORY_EVENTS = ['cos:memory:updated', 'cos:memory:deleted'];

/**
 * Editor for one memory. `onArchive` (optional) adds an Archive action so a
 * memory opened from a deep link (an agent card's "Memories sent") can be
 * retired without hunting for it in the list; it resolves truthy on success.
 */
export default function MemoryEditModal({ memory, apps, onSave, onClose, onArchive }) {
  const mounted = useMounted();
  const [formData, setFormData] = useState({
    content: memory.content || '',
    summary: memory.summary || '',
    type: normalizeMemoryType(memory.type),
    category: memory.category || 'other',
    tags: memory.tags || [],
    sourceAppId: memory.sourceAppId || '',
    importance: memory.importance || 0.5,
    confidence: memory.confidence || 0.8
  });
  const [newTag, setNewTag] = useState('');
  const [saving, setSaving] = useState(false);
  const [fullMemory, setFullMemory] = useState(memory.content && Number.isInteger(memory.version) && memory.version > 0 ? memory : null);
  const [changeReason, setChangeReason] = useState('');
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const latest = useSocketResource(
    async ({ signal }) => {
      const result = await getMemory(memory.id, { signal, silent: true });
      if (result?.id !== memory.id || !Number.isInteger(result.version) || result.version < 1) throw new Error('Invalid memory revision response');
      return result;
    },
    {
      namespace: 'cos', events: MEMORY_EVENTS, resourceKey: memory.id,
      matchesEvent: payload => payload?.id === memory.id
    }
  );
  // Hydrate only once per editor identity. Later resource reads update revision
  // metadata/history, never the draft or its expectedVersion.
  useEffect(() => {
    if (fullMemory?.id === memory.id || latest.data?.id !== memory.id) return;
    const full = latest.data;
    setFullMemory(full);
    setFormData({
      content: full.content || '',
      summary: full.summary || '',
      type: normalizeMemoryType(full.type),
      category: full.category || 'other',
      tags: full.tags || [],
      sourceAppId: full.sourceAppId || '',
      importance: full.importance ?? 0.5,
      confidence: full.confidence ?? 0.8
    });
  }, [latest.data, memory.id, fullMemory]);
  const loaded = fullMemory?.id === memory.id;
  const readOnly = loaded && isPersistentMindPrivateMemory(latest.data || fullMemory);
  const newerRevision = loaded && latest.data?.version > fullMemory.version;
  const retired = loaded && latest.data?.status === 'archived' && fullMemory.status !== 'archived';

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (saving || readOnly || fullMemory?.id !== memory.id) return;
    if (!formData.content.trim()) {
      toast.error('Content is required');
      return;
    }

    setSaving(true);
    const result = await updateMemory(memory.id, {
      expectedVersion: fullMemory?.version,
      changeReason: changeReason || undefined,
      content: formData.content,
      summary: formData.summary,
      type: formData.type,
      category: formData.category,
      tags: formData.tags,
      sourceAppId: formData.sourceAppId || null,
      importance: formData.importance,
      confidence: formData.confidence
    }, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to update memory');
      return null;
    });
    if (!mounted.current) return;
    setSaving(false);

    if (result) {
      toast.success('Memory updated');
      onSave(result);
    }
  };

  const handleArchive = async () => {
    if (archiving) return;
    setArchiving(true);
    const archived = await onArchive(memory.id);
    if (!mounted.current) return;
    setArchiving(false);
    if (!archived) setConfirmingArchive(false);
  };

  const handleAddTag = () => {
    const tag = newTag.trim().toLowerCase();
    if (tag && !formData.tags.includes(tag)) {
      setFormData({ ...formData, tags: [...formData.tags, tag] });
      setNewTag('');
    }
  };

  const handleRemoveTag = (tagToRemove) => {
    setFormData({ ...formData, tags: formData.tags.filter(t => t !== tagToRemove) });
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddTag();
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      // EditMemory historically had no backdrop-click dismiss; preserve.
      closeOnBackdrop={false}
      // Esc-to-close wasn't wired either; preserve so a stray Esc while typing
      // in the content textarea doesn't lose user work.
      closeOnEsc={false}
      size="lg"
      backdropClassName="bg-black/50"
      panelClassName="bg-port-card border border-port-border rounded-xl p-4 sm:p-6"
      ariaLabelledBy="memory-edit-title"
    >
      <div className="flex items-center justify-between mb-4">
          <h2 id="memory-edit-title" className="text-lg sm:text-xl font-bold text-white">{readOnly ? 'Memory Details' : 'Edit Memory'}</h2>
          <button
            onClick={onClose}
            aria-label={readOnly ? 'Close memory details' : 'Close edit memory'}
            className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-500 hover:text-white transition-colors rounded-lg"
          >
            <X size={22} aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {latest.error && <p role="alert" className="text-port-error">{latest.error.message || 'Unable to refresh memory'} <button type="button" onClick={latest.refetch} className="ml-2 rounded-lg border border-port-border px-3 py-1.5 text-sm text-gray-300 hover:bg-port-border/70 focus:outline-hidden focus:ring-2 focus:ring-port-accent">Retry memory</button></p>}
          {!loaded && !latest.error && <p role="status">Loading memory…</p>}
          {readOnly && (
            <Banner tone="info" icon={Lock} title="Read-only Persistent Mind memory">
              Only the Persistent Mind may edit or archive its memories.
            </Banner>
          )}
          {(newerRevision || retired) && <p role="status" className="text-port-warning">
            {retired ? 'This memory has been retired.' : 'A newer revision exists.'} Your draft and loaded version are preserved. Close and reopen to load the latest revision.
          </p>}
          <fieldset disabled={!loaded || saving || readOnly} hidden={!loaded} className="min-w-0 space-y-4">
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
                <option value="other">Other</option>
                <option value="codebase">Codebase</option>
                <option value="workflow">Workflow</option>
                <option value="tools">Tools</option>
                <option value="architecture">Architecture</option>
                <option value="patterns">Patterns</option>
                <option value="conventions">Conventions</option>
                <option value="preferences">Preferences</option>
                <option value="values">Values</option>
                <option value="system">System</option>
                <option value="project">Project</option>
                {!['other', 'codebase', 'workflow', 'tools', 'architecture', 'patterns', 'conventions', 'preferences', 'values', 'system', 'project'].includes(formData.category) && (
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

          {/* Tags */}
          <div>
            <span className="block text-sm text-gray-400 mb-2">Tags</span>
            <div className="flex flex-wrap gap-2 mb-3">
              {formData.tags.map(tag => (
                <span
                  key={tag}
                  className="flex items-center gap-2 px-3 py-2 min-h-[36px] bg-port-border rounded-lg text-sm text-gray-300"
                >
                  {tag}
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => handleRemoveTag(tag)}
                      aria-label={`Remove tag ${tag}`}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </span>
              ))}
            </div>
            {!readOnly && (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newTag}
                  onChange={e => setNewTag(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Add tag..."
                  aria-label="Add tag"
                  className="flex-1 px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden"
                />
                <button
                  type="button"
                  onClick={handleAddTag}
                  disabled={!newTag.trim()}
                  aria-label="Add tag"
                  className="px-4 py-3 min-h-[44px] min-w-[44px] flex items-center justify-center bg-port-border hover:bg-port-border/70 text-gray-300 rounded-lg text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Plus size={20} />
                </button>
              </div>
            )}
          </div>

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

          {/* Source Info (read-only) */}
          {(memory.sourceTaskId || memory.sourceAgentId || (fullMemory?.sourceTaskId) || (fullMemory?.sourceAgentId)) && (
            <div className="text-xs text-gray-500 p-3 bg-port-bg rounded-lg">
              <div className="font-medium mb-1">Source Information</div>
              {(memory.sourceTaskId || fullMemory?.sourceTaskId) && (
                <div>Task: {memory.sourceTaskId || fullMemory?.sourceTaskId}</div>
              )}
              {(memory.sourceAgentId || fullMemory?.sourceAgentId) && (
                <div>Agent: {memory.sourceAgentId || fullMemory?.sourceAgentId}</div>
              )}
              {formData.sourceAppId && (
                <div>App: {getAppName(formData.sourceAppId, apps, formData.sourceAppId)}</div>
              )}
            </div>
          )}

          {!readOnly && (
            <FormField label="Reason for change" labelClassName="block text-sm text-gray-400 mb-2">
              <input value={changeReason} onChange={e => setChangeReason(e.target.value)}
                maxLength={2000} className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2" />
            </FormField>
          )}
          </fieldset>

          {loaded && memory.id && <MemoryRunsUsedBy memoryId={memory.id} />}
          {loaded && <MemoryHistory memory={latest.data || fullMemory} />}

          {!readOnly && confirmingArchive && (
            <InlineConfirmRow
              autoFocus
              aria-label="Confirm archive memory"
              question="Archive this memory? Agents stop receiving it and it leaves search. Its contents and history remain stored."
              confirmText={archiving ? 'Archiving…' : 'Archive'}
              confirmDisabled={archiving}
              confirmTitle="Confirm archive"
              cancelTitle="Cancel archive"
              onConfirm={handleArchive}
              onCancel={() => setConfirmingArchive(false)}
            />
          )}

          {/* Actions */}
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-4">
            {!readOnly && onArchive && loaded && latest.data?.status !== 'archived' && (
              <button
                type="button"
                onClick={() => setConfirmingArchive(true)}
                disabled={saving || archiving || confirmingArchive}
                className="sm:mr-auto flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] text-sm border border-port-border text-gray-400 hover:text-port-error hover:border-port-error/50 rounded-lg transition-colors disabled:opacity-50"
              >
                <Archive size={18} aria-hidden="true" />
                Archive
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-3 min-h-[44px] text-sm text-gray-400 hover:text-white transition-colors rounded-lg"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </button>
            {!readOnly && (
              <button
                type="submit"
                disabled={saving || fullMemory?.id !== memory.id || !formData.content.trim()}
                className="flex items-center justify-center gap-2 px-5 py-3 min-h-[44px] bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Save size={18} />
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            )}
          </div>
        </form>
    </Modal>
  );
}
