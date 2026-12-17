import { useState } from 'react';
import { Plus, Trash2 } from '../../icons';

/** Tag chips with remove buttons plus an add-tag input; `onChange` receives the next tag list. */
export default function MemoryTagEditor({ tags, onChange, readOnly }) {
  const [newTag, setNewTag] = useState('');

  const handleAddTag = () => {
    const tag = newTag.trim().toLowerCase();
    if (tag && !tags.includes(tag)) {
      onChange([...tags, tag]);
      setNewTag('');
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddTag();
    }
  };

  return (
    <div>
      <span className="block text-sm text-gray-400 mb-2">Tags</span>
      <div className="flex flex-wrap gap-2 mb-3">
        {tags.map(tag => (
          <span
            key={tag}
            className="flex items-center gap-2 px-3 py-2 min-h-[36px] bg-port-border rounded-lg text-sm text-gray-300"
          >
            {tag}
            {!readOnly && (
              <button
                type="button"
                onClick={() => onChange(tags.filter(t => t !== tag))}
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
            aria-label="New tag"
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
  );
}
