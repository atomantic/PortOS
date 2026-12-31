import LimitedTextarea from '../ui/LimitedTextarea.jsx';
import { Edit3, Lock, Play, Unlock, X } from '../icons';
import { ENTRY_LABEL_MAX, isEntryFormInvalid } from './useLockedEntryList.js';

const DEFAULT_DISABLED_RENDER_HINT = 'Save the world and configure a render backend to enable';

/**
 * 44px bulk-lock toggle button shared by Universe Builder list editors.
 * Shows Lock when every entry is locked (click unlocks all); Unlock for the
 * all-unlocked and mixed states so a click locks the remaining holdouts.
 */
export function BulkLockButton({
  allLocked,
  onToggle,
  itemPlural,
  actionLabel,
}) {
  const title = allLocked
    ? `Unlock all ${itemPlural} — ${actionLabel} may overwrite them`
    : `Lock all ${itemPlural} — ${actionLabel} will preserve them`;
  const ariaLabel = allLocked ? `Unlock all ${itemPlural}` : `Lock all ${itemPlural}`;

  return (
    <button
      onClick={onToggle}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={allLocked}
      className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded ${
        allLocked
          ? 'text-port-accent hover:bg-port-accent/20'
          : 'text-gray-500 hover:text-gray-300'
      }`}
    >
      {allLocked ? <Lock size={14} /> : <Unlock size={14} />}
    </button>
  );
}

/**
 * Inline Add / Edit form for locked Universe Builder entries.
 * Disables Save whenever label or prompt is blank or prompt exceeds limit,
 * keeping UI disabled state aligned with useLockedEntryList's submit guards.
 */
export function LockedEntryForm({
  variant = 'add',
  className = '',
  extraFields = null,
  label,
  onLabelChange,
  labelAriaLabel,
  labelPlaceholder = undefined,
  prompt,
  onPromptChange,
  promptAriaLabel,
  promptPlaceholder = undefined,
  promptRows = 2,
  promptLimit,
  onSave,
  onCancel,
}) {
  const isAdd = variant === 'add';
  const saveDisabled = isEntryFormInvalid(label, prompt, promptLimit);
  const wrapperClass = isAdd
    ? `bg-port-bg border border-port-border rounded p-2 flex flex-col gap-2${className ? ` ${className}` : ''}`
    : `flex flex-col gap-1${className ? ` ${className}` : ''}`;

  return (
    <div className={wrapperClass}>
      {extraFields}
      <input
        value={label}
        onChange={(e) => onLabelChange(e.target.value)}
        placeholder={labelPlaceholder}
        aria-label={labelAriaLabel}
        className="bg-port-card border border-port-border rounded px-2 py-1 text-white text-sm"
        maxLength={ENTRY_LABEL_MAX}
      />
      <LimitedTextarea
        aria-label={promptAriaLabel}
        value={prompt}
        onChange={(e) => onPromptChange(e.target.value)}
        placeholder={promptPlaceholder}
        className="bg-port-card border border-port-border rounded px-2 py-1 text-white text-sm"
        rows={promptRows}
        limit={promptLimit}
      />
      <div className={isAdd ? 'flex items-center gap-2' : 'flex gap-2'}>
        <button
          onClick={onSave}
          disabled={saveDisabled}
          className="port-studio-btn port-studio-btn-primary min-h-[40px] sm:min-h-0"
        >
          Save
        </button>
        <button
          onClick={onCancel}
          className={`text-xs px-2 py-1 bg-port-bg ${isAdd ? 'hover:bg-port-border ' : ''}text-gray-300 rounded min-h-[40px] sm:min-h-0`}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * 44px touch-target row action bar (Render, Lock, Edit, Remove) with an
 * optional leading actions slot (e.g. VariationCard's Promote popover) and
 * optional visible text label on the Render button.
 */
export function EntryRowActions({
  leadingActions = null,
  onRender = null,
  canRender = false,
  renderButtonLabel = null,
  itemLabel = 'entry',
  disabledRenderHint = DEFAULT_DISABLED_RENDER_HINT,
  locked = false,
  onToggleLock,
  onStartEdit,
  onRemove,
}) {
  const renderLabel = canRender ? `Render this ${itemLabel}` : disabledRenderHint;
  const lockLabel = locked
    ? `Locked — AI expand will preserve this ${itemLabel}`
    : `Lock this ${itemLabel} against AI expand`;

  return (
    <div className="flex items-center gap-2">
      {leadingActions}
      {onRender && (
        <button
          onClick={onRender}
          disabled={!canRender}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-accent disabled:opacity-30 disabled:cursor-not-allowed rounded"
          title={renderLabel}
          aria-label={renderLabel}
        >
          <Play size={14} />
          {renderButtonLabel && <span className="ml-1 text-xs">{renderButtonLabel}</span>}
        </button>
      )}
      <button
        onClick={onToggleLock}
        className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded ${
          locked ? 'text-port-accent hover:bg-port-accent/20' : 'text-gray-500 hover:text-gray-300'
        }`}
        title={lockLabel}
        aria-label={lockLabel}
        aria-pressed={locked}
      >
        {locked ? <Lock size={14} /> : <Unlock size={14} />}
      </button>
      <button
        onClick={onStartEdit}
        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-accent rounded"
        title="Edit"
        aria-label="Edit"
      >
        <Edit3 size={14} />
      </button>
      <button
        onClick={onRemove}
        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-error rounded"
        title="Remove"
        aria-label="Remove"
      >
        <X size={14} />
      </button>
    </div>
  );
}
