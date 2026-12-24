import { CheckCheck, Edit2, ExternalLink, RefreshCw, Save, Sparkles, Trash2, X } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ConfidenceBadge from './ConfidenceBadge';
import { DESTINATIONS, MANUAL_DESTINATIONS, destinationInfo } from './constants';
import { timeAgo } from '../../lib/formatters';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// One shared card for the four Brain Inbox row kinds (needs review, error,
// filed, done). The kinds differ only in tone and in which actions they offer;
// keeping them in one component keeps touch targets and busy handling from
// drifting apart again.
const TOUCH = 'min-h-[44px] min-w-[44px]';
const CHIP_BTN = `flex ${TOUCH} items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border transition-colors disabled:opacity-50 disabled:cursor-not-allowed`;

const VARIANTS = {
  review: { box: 'border border-port-warning/30', text: 'text-white', icon: 'text-gray-400', time: 'text-gray-500' },
  error: { box: 'border border-port-error/30', text: 'text-white', icon: 'text-gray-400', time: 'text-gray-500' },
  filed: { box: 'border', text: 'text-white', icon: 'text-gray-400', time: 'text-gray-500' },
  done: { box: 'border border-port-border/50 opacity-60', text: 'text-gray-400 line-through', icon: 'text-gray-500', time: 'text-gray-600' },
};

function DeleteConfirm({ entry, del, className }) {
  return (
    <InlineConfirmRow
      question="Delete this entry? This cannot be undone."
      className={className}
      confirmTitle="Confirm delete"
      cancelTitle="Cancel delete"
      onConfirm={() => del.onDelete(entry.id)}
      onCancel={() => del.setConfirmingId(null)}
    />
  );
}

function EditArea({ entry, editor, busy }) {
  return (
    <div className="flex-1 min-w-0 flex gap-2">
      <textarea
        aria-label="Edit item text"
        value={editor.text}
        onChange={(e) => editor.setText(e.target.value)}
        className="flex-1 px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm resize-none"
        rows={3}
        autoFocus
      />
      <div className="flex flex-col gap-2">
        <button
          onClick={() => editor.onSave(entry.id)}
          disabled={busy}
          className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 transition-colors text-port-success hover:bg-port-success/20 rounded disabled:opacity-50`}
          title="Save changes" aria-label="Save changes"
        >
          <Save size={14} />
        </button>
        <button
          onClick={editor.onCancel}
          className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 transition-colors text-gray-400 hover:bg-port-border/50 rounded`}
          title="Cancel editing" aria-label="Cancel editing"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

function DoneButton({ entry, busy, onMarkDone, title }) {
  return (
    <button
      onClick={() => onMarkDone(entry.id)}
      disabled={busy}
      className={`${CHIP_BTN} text-gray-400 hover:text-port-success`}
      title={title}
    >
      <CheckCheck size={12} />
      Done
    </button>
  );
}

function ViewButton({ entry, view, className = 'text-gray-400' }) {
  if (!entry.filed?.destinationId) return null;
  return (
    <button
      onClick={() => view.onOpen(entry.filed)}
      className={`${CHIP_BTN} ${className} hover:text-white`}
      title={view.title(entry.filed)}
    >
      <ExternalLink size={12} />
      View
    </button>
  );
}

function DestinationBadge({ info }) {
  const Icon = info.icon;
  return (
    <span className={`flex items-center gap-1 px-2 py-1 text-xs rounded border ${info.color}`}>
      <Icon size={12} />
      {info.label}
    </span>
  );
}

function FixControls({ entry, fix, busy }) {
  const fixRef = useSwapFocus(fix.fixingId === entry.id);
  if (fix.fixingId !== entry.id) {
    return (
      <button
        ref={fixRef}
        onClick={() => fix.onStart(entry.id)}
        className={`${CHIP_BTN} text-gray-400 hover:text-white`}
        title="Fix/move to different destination"
      >
        <Edit2 size={12} />
        Fix
      </button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        ref={fixRef}
        aria-label="Fix destination"
        value={fix.destination}
        onChange={(e) => fix.setDestination(e.target.value)}
        className={`${TOUCH} px-2 py-1 text-xs bg-port-bg border border-port-border rounded text-white`}
        title="Select new destination"
      >
        <option value="">Select...</option>
        {MANUAL_DESTINATIONS
          .filter(d => d !== entry.filed?.destination)
          .map(d => (
            <option key={d} value={d}>{DESTINATIONS[d].label}</option>
          ))}
      </select>
      <button
        onClick={() => fix.onFix(entry.id)}
        disabled={busy}
        className={`${TOUCH} px-2 py-1 text-xs rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 disabled:opacity-50`}
        title="Move to selected destination"
      >
        Move
      </button>
      <button
        onClick={fix.onCancel}
        className={`${TOUCH} px-2 py-1 text-xs text-gray-400 hover:text-white`}
        title="Cancel fix"
      >
        Cancel
      </button>
    </div>
  );
}

function RetryButton({ entry, retryingId, onRetry, label, busy }) {
  const retrying = retryingId === entry.id;
  return (
    <button
      onClick={() => onRetry(entry.id)}
      disabled={retrying || busy}
      className={`${CHIP_BTN} ${retrying ? 'text-gray-600' : 'text-gray-400 hover:text-white'}`}
      title="Retry AI classification"
    >
      <RefreshCw size={12} className={retrying ? 'animate-spin' : ''} />
      {retrying ? 'Classifying...' : label}
    </button>
  );
}

/**
 * Props:
 * - variant: 'review' | 'error' | 'filed' | 'done'
 * - rowProps / highlight: linked-row ref + aria props and ring class
 * - busy: a mutation for this entry is in flight (actions disabled)
 * - editor {editingId, text, setText, onStart, onSave, onCancel}
 * - del {confirmingId, setConfirmingId, onDelete}
 * - fix {fixingId, destination, setDestination, onStart, onFix, onCancel}
 * - view {onOpen(filed), title(filed)}
 * - onResolve, onMarkDone, onRetry, retryingId
 */
export default function InboxEntryCard({
  entry, variant, rowProps, highlight, busy = false,
  editor, del, fix, view, onResolve, onMarkDone, onRetry, retryingId,
}) {
  const tone = VARIANTS[variant];
  const editable = variant === 'review' || variant === 'error';
  const editing = editable && editor.editingId === entry.id;
  const editRef = useSwapFocus(editing);
  const confirming = del.confirmingId === entry.id;
  const destInfo = variant === 'filed' || variant === 'done' ? destinationInfo(entry) : null;
  const cleanedUp = entry.classification?.cleanedUp && entry.classification.cleanedUp !== entry.capturedText
    ? entry.classification.cleanedUp : null;
  const isCorrected = entry.status === 'corrected';
  const boxClass = variant === 'filed'
    ? `${tone.box} ${isCorrected ? 'border-blue-500/30' : 'border-port-border'}`
    : tone.box;
  const timestamp = timeAgo(variant === 'done' ? (entry.doneAt || entry.capturedAt) : entry.capturedAt);

  const deleteButton = (
    <button
      onClick={() => del.setConfirmingId(entry.id)}
      className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 transition-colors ${tone.icon} hover:text-port-error`}
      title="Delete entry" aria-label="Delete entry"
    >
      <Trash2 size={14} />
    </button>
  );

  return (
    <div
      {...rowProps}
      className={`p-3 bg-port-card ${boxClass} rounded-lg ${highlight}`}
    >
      <div className={`flex items-start justify-between gap-2 ${variant === 'error' ? 'mb-1' : 'mb-2'}`}>
        {editing ? (
          <EditArea entry={entry} editor={editor} busy={busy} />
        ) : editable ? (
          <>
            <p className="text-white flex-1 min-w-0 break-words">{entry.capturedText}</p>
            <div className="flex gap-2">
              <button
                ref={editRef}
                onClick={() => editor.onStart(entry)}
                className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 transition-colors text-gray-400 hover:text-white`}
                title="Edit text" aria-label="Edit text"
              >
                <Edit2 size={14} />
              </button>
              {deleteButton}
            </div>
          </>
        ) : (
          <>
            <div className="flex-1 min-w-0 break-words">
              <p className={tone.text}>
                {variant === 'filed' && entry.creative && (
                  <Sparkles className="inline w-3.5 h-3.5 text-port-accent-2 mr-1.5 -mt-0.5" aria-label="Creative note" />
                )}
                {entry.capturedText}
              </p>
              {variant === 'filed' && cleanedUp && (
                <p className="text-sm text-gray-300 mt-1 pl-3 border-l-2 border-port-accent/30">{cleanedUp}</p>
              )}
              {entry.classification?.title && (
                <p className={`text-sm mt-1 ${variant === 'done' ? 'text-gray-500' : 'text-gray-400'}`}>
                  → {entry.classification.title}
                </p>
              )}
              {variant === 'filed' && entry.classification?.thoughts && (
                <p className="text-xs text-port-accent/70 italic mt-1">{entry.classification.thoughts}</p>
              )}
            </div>
            <div className="flex gap-1">
              {deleteButton}
              <span className={`text-xs ${tone.time} whitespace-nowrap`}>{timestamp}</span>
            </div>
          </>
        )}
        {variant === 'review' && <span className="text-xs text-gray-500 whitespace-nowrap">{timestamp}</span>}
      </div>

      {variant === 'review' && (
        <>
          {cleanedUp && (
            <p className="text-sm text-gray-300 mb-2 pl-3 border-l-2 border-port-accent/30">{cleanedUp}</p>
          )}
          {entry.classification?.thoughts && (
            <p className="text-xs text-port-accent/70 italic mb-2">{entry.classification.thoughts}</p>
          )}
          {entry.classification?.reasons && (
            <p className="text-xs text-gray-500 mb-2">{entry.classification.reasons.join(' • ')}</p>
          )}
        </>
      )}
      {variant === 'error' && (
        <p role="status" className="text-xs text-port-error mb-2">{entry.error?.message || 'Unknown error'}</p>
      )}

      {confirming && <DeleteConfirm entry={entry} del={del} className={editable ? undefined : 'mb-2'} />}

      {variant === 'review' && !confirming && !editing && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-gray-500">Route to:</span>
          {MANUAL_DESTINATIONS.map(dest => {
            const info = DESTINATIONS[dest];
            const Icon = info.icon;
            return (
              <button
                key={dest}
                onClick={() => onResolve(entry.id, dest)}
                disabled={busy}
                className={`flex ${TOUCH} items-center justify-center gap-1 px-2 py-1 text-xs rounded border ${info.color} hover:opacity-80 transition-opacity disabled:opacity-50`}
                title={`Route to ${info.label}`}
              >
                <Icon size={12} />
                {info.label}
              </button>
            );
          })}
          <DoneButton entry={entry} busy={busy} onMarkDone={onMarkDone} title="Mark as done without filing" />
          <RetryButton entry={entry} retryingId={retryingId} onRetry={onRetry} label="Retry AI" busy={busy} />
        </div>
      )}

      {variant === 'error' && !confirming && !editing && (
        <RetryButton entry={entry} retryingId={retryingId} onRetry={onRetry} label="Retry" busy={busy} />
      )}

      {variant === 'filed' && (
        <div className="flex items-center gap-2 flex-wrap">
          <DestinationBadge info={destInfo} />
          <ConfidenceBadge confidence={entry.classification?.confidence} />
          {isCorrected && (
            <span className="text-xs text-blue-400">
              (corrected from {entry.correction?.previousDestination})
            </span>
          )}
          <ViewButton entry={entry} view={view} />
          <DoneButton entry={entry} busy={busy} onMarkDone={onMarkDone} title="Mark as done" />
          <FixControls entry={entry} fix={fix} busy={busy} />
        </div>
      )}

      {variant === 'done' && (
        <div className="flex items-center gap-2">
          <DestinationBadge info={destInfo} />
          <ViewButton entry={entry} view={view} className="text-gray-500" />
        </div>
      )}
    </div>
  );
}
