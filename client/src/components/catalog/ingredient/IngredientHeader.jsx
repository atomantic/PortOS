// Flush page header for the catalog ingredient editor: back link, the page's
// own <h1> (`heading`) and type badge, the caller's record controls
// (`children`), then the unsaved status, Save, Thread and an inline-confirmed
// Delete. An idea also shows what it became, or that it was dropped.

import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { ArrowLeft, Loader2, Save, Trash2 } from '../../icons';
import PageHeader from '../../PageHeader';
import AddToThreadButton from '../../threads/AddToThreadButton';
import DevelopAsMenu from '../../threads/DevelopAsMenu';
import DevelopedAsLinks from '../../threads/DevelopedAsLinks';
import { CATALOG_BADGE_BY_ID } from '../../../lib/catalogTypes';
import { resolveReviewQueueItem } from '../../../services/apiReview.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

export default function IngredientHeader({ heading, title, record, name, backPath, backLabel, isDirty, overlongVideoDescription, saving, saveDisabled, onSave, readOnly, onDelete, onReopened, children }) {
  const [armedDelete, setArmedDelete] = useState(false);
  const deleteRef = useSwapFocus(armedDelete);
  const badgeClass = CATALOG_BADGE_BY_ID[record.type] || 'bg-gray-500/20 text-gray-300 border-gray-500/40';
  const [reopening, setReopening] = useState(false);
  // "Drop" on the Brain's daily question marked this note done; nothing else on the page can say so.
  const reopen = async () => {
    setReopening(true);
    const reopened = await resolveReviewQueueItem(`brain-question:idea:catalog.ingredient:${record.id}`, { operation: 'undo-drop' }).catch(() => null);
    setReopening(false);
    if (reopened) onReopened();
  };
  const confirmDelete = () => {
    setArmedDelete(false);
    onDelete();
  };
  const unwrappedHeading = heading?.type === 'h1' ? heading.props?.children : heading;
  const resolvedTitle = title ?? unwrappedHeading ?? record.name ?? '(untitled)';
  return (
    <header className="shrink-0">
      <PageHeader
        compact
        leading={
          <Link to={backPath} aria-label={`Back to ${backLabel}`} title="Back"
            className="shrink-0 inline-flex items-center justify-center min-w-[40px] min-h-[40px] -ml-2 rounded-lg text-gray-400 hover:text-port-text">
            <ArrowLeft size={18} aria-hidden="true" />
          </Link>
        }
        title={resolvedTitle}
        titleTooltip={`${name || record.name || '(untitled)'}\n${record.id}`}
        subtitle={
          <span className="inline-flex items-center gap-2">
            <span className={`shrink-0 text-[10px] uppercase tracking-wider font-normal px-2 py-0.5 rounded border ${badgeClass}`}>
              {record.type}
            </span>
          </span>
        }
        actions={
          <>
            {children}
            {isDirty && <span className="text-xs text-port-warning" role="status">Unsaved changes</span>}
            {overlongVideoDescription && <span className="text-xs text-port-error" role="alert">Shorten the description for linked music videos before saving.</span>}
            <button type="button" onClick={onSave} disabled={saveDisabled}
              className="port-btn port-btn-primary inline-flex items-center gap-1.5 min-h-[40px]">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
            </button>
            <AddToThreadButton
              refItem={{
                kind: 'catalog.ingredient',
                id: record.id,
                label: name || record.name || record.id
              }}
              buttonText="Thread"
              className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-2 rounded-lg text-sm border border-port-border text-gray-300 hover:text-white hover:border-port-accent/40 transition-colors"
            />
            {record.type === 'idea' && <DevelopAsMenu source={{ kind: 'catalog.ingredient', id: record.id }} />}
            {armedDelete ? (
              <span className="inline-flex items-center gap-1 text-sm">
                <span className="text-gray-400 px-1">Delete?</span>
                <button type="button" onClick={confirmDelete} disabled={readOnly}
                  className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 rounded-lg bg-port-error/20 text-port-error hover:bg-port-error/30 font-medium">
                  <Trash2 size={14} aria-hidden="true" /> Yes, delete
                </button>
                <button ref={deleteRef} type="button" onClick={() => setArmedDelete(false)}
                  className="min-h-[40px] px-3 py-2 rounded-lg text-gray-400 hover:text-white">
                  Cancel
                </button>
              </span>
            ) : (
              <button ref={deleteRef} type="button" onClick={() => setArmedDelete(true)} disabled={readOnly}
                className="inline-flex items-center justify-center gap-1.5 min-w-[40px] min-h-[40px] px-2.5 sm:px-3 py-2 rounded-lg text-sm border border-port-border text-gray-400 hover:text-port-error"
                aria-label="Delete ingredient" title="Delete">
                <Trash2 size={14} aria-hidden="true" /> <span className="hidden sm:inline">Delete</span>
              </button>
            )}
          </>
        }
      />
      {record.type === 'idea' && (
        <div className="px-3 sm:px-4 border-b border-port-border">
          <DevelopedAsLinks kind="catalog.ingredient" id={record.id} />
          {record.payload?.status === 'done' && (
            <p className="flex flex-wrap items-center gap-2 py-1 text-xs text-port-text-muted">
              You dropped this idea, so it is not suggested any more.
              <button type="button" disabled={reopening || readOnly} onClick={reopen} className="port-btn port-btn-secondary min-h-[44px] px-2 py-1 text-xs pointer-fine:min-h-0">Reopen</button>
            </p>
          )}
        </div>
      )}
    </header>
  );
}
