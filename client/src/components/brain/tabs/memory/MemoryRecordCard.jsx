import { useNavigate } from '../../../../lib/router/index.js';
import { Edit2, Trash2, Save, CheckCircle2, Library, MessageSquareText, Target } from '../../../icons';
import AddToThreadButton from '../../../threads/AddToThreadButton';
import DevelopAsMenu from '../../../threads/DevelopAsMenu';
import DevelopedAsLinks from '../../../threads/DevelopedAsLinks';
import IdeaMatchLine from '../../../threads/IdeaMatchLine';
import { createGoal } from '../../../../services/apiGoals.js';
import toast from '../../../ui/Toast';
import Banner from '../../../ui/Banner';
import BrailleSpinner from '../../../BrailleSpinner';
import InlineConfirmRow from '../../../ui/InlineConfirmRow';
import CopyableId from '../../../ui/CopyableId';
import { DevelopIdeaButton } from '../../IdeaWorkbench';
import MemoryImagePreview from '../../MemoryImagePreview';
import { PROJECT_STATUS_COLORS, IDEA_STATUS_COLORS, ADMIN_STATUS_COLORS } from '../../constants';
import { timeAgo, formatCount, formatDateNumeric } from '../../../../lib/formatters';
import MemoryRecordForm from './MemoryRecordForm';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';
import { transcriptTeaser } from './memoryRecordApi.js';
import { readerSearch } from './readerSearch.js';

// Inline editor shared by the list card and the reader sidebar.
export function MemoryRecordEditPanel({ type, record, edit, panelRef }) {
  const { status, form, setForm, saving, onSave, onCancel, onRetry } = edit;
  return (
    <div ref={panelRef} role="group" aria-label={`Edit ${record.name || record.title || 'entry'}`} className="p-4 bg-port-card border border-port-accent/50 rounded-lg">
      {status === 'loading' ? <BrailleSpinner text="Loading entry for editing" /> : status === 'error' ? (
        <Banner tone="error" title="Couldn't load this entry for editing">
          The full record must load before changes can be saved.
          <button onClick={() => onRetry(record)} className="block min-h-[44px] text-port-accent hover:underline">Retry</button>
        </Banner>
      ) : (
        <fieldset disabled={status === 'saving'}><MemoryRecordForm type={type} form={form} setForm={setForm} /></fieldset>
      )}
      <div className="flex items-center gap-2 mt-3">
        <button
          onClick={onSave}
          disabled={status !== 'ready' || saving}
          className="port-btn port-btn-tint flex items-center gap-1 px-3 py-1.5 rounded disabled:opacity-50"
        >
          <Save size={14} />
          Save
        </button>
        <button onClick={onCancel} className="px-3 py-1.5 text-gray-400 hover:text-white">
          Cancel
        </button>
      </div>
    </div>
  );
}

const THREAD_KINDS = {
  projects: 'brain.project',
  people: 'brain.person',
  admin: 'brain.admin',
  memories: 'brain.memory',
  ideas: 'brain.idea',
};

export default function MemoryRecordCard({
  type, record, edit, isSelected, basePath, search, confirmingDelete,
  onMarkDone, onSendToCatalog, onEdit, onRequestDelete, onCancelDelete, onDelete, developedThreads, ideaMatch,
}) {
  const navigate = useNavigate();
  const editRef = useSwapFocus(Boolean(edit));
  const readMemory = () => navigate(`${basePath}/memories/${encodeURIComponent(record.id)}${readerSearch(search, record.textMatch)}`);
  if (edit) return <MemoryRecordEditPanel type={type} record={record} edit={edit} panelRef={editRef} />;
  return (
    <div
      className={`p-4 bg-port-card rounded-lg transition-colors ${
        isSelected
          ? 'border-2 border-port-accent ring-1 ring-port-accent/30 bg-port-card/90 shadow-sm'
          : 'border border-port-border hover:border-port-border/80'
      }`}
    >
      <div className="flex flex-col sm:flex-row items-start justify-between gap-2">
        {/* min-w-0: without it a flex child won't shrink below its content's
            intrinsic width, so a long unbreakable code block in an imported
            transcript blows the row out and shoves the action buttons off
            the page. */}
        <div className="flex-1 min-w-0 w-full">
          {type === 'people' && (
            <>
              <h2 className="font-medium text-white">{record.name}</h2>
              {record.context && <p className="text-sm text-gray-400 mt-1">{record.context}</p>}
              {record.followUps?.length > 0 && (
                <div className="mt-2">
                  <span className="text-xs text-gray-500">Follow-ups:</span>
                  <ul className="list-disc list-inside text-sm text-gray-400">
                    {record.followUps.map((f, i) => <li key={i}>{f}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}

          {type === 'projects' && (
            <>
              <div className="flex items-center gap-2">
                <h2 className="font-medium text-white">{record.name}</h2>
                <span className={`px-2 py-0.5 text-xs rounded border ${PROJECT_STATUS_COLORS[record.status]}`}>
                  {record.status}
                </span>
              </div>
              <p className="text-sm text-port-accent mt-1">Next: {record.nextAction}</p>
              {record.notes && <p className="text-sm text-gray-400 mt-1">{record.notes}</p>}
            </>
          )}

          {type === 'ideas' && (
            <>
              <div className="flex items-center gap-2">
                <h2 className="font-medium text-white">
                  <button
                    onClick={() => navigate(`${basePath}/ideas/${encodeURIComponent(record.id)}${search}`)}
                    className="text-left hover:text-port-accent pointer-coarse:min-h-11"
                    aria-label={`Read ${record.title || 'idea'}`}
                  >
                    {record.title}
                  </button>
                </h2>
                <span className={`px-2 py-0.5 text-xs rounded border ${IDEA_STATUS_COLORS[record.status || 'active']}`}>
                  {record.status || 'active'}
                </span>
              </div>
              <p className="text-sm text-yellow-400 mt-1">{record.oneLiner}</p>
              {record.notes && <p className="text-sm text-gray-400 mt-1">{record.notes}</p>}
              <div className="mt-2">
                <DevelopIdeaButton idea={record} onQueued={id => navigate(`/brain/ideas?view=workbench&sketch=${encodeURIComponent(id)}`)} />
              </div>
              <DevelopedAsLinks kind="brain.idea" id={record.id} threads={developedThreads || []} />
              {ideaMatch && <IdeaMatchLine key={ideaMatch.project.id} match={ideaMatch} />}
            </>
          )}

          {type === 'admin' && (
            <>
              <div className="flex items-center gap-2">
                <h2 className="font-medium text-white">{record.title}</h2>
                <span className={`px-2 py-0.5 text-xs rounded border ${ADMIN_STATUS_COLORS[record.status]}`}>
                  {record.status}
                </span>
              </div>
              {record.dueDate && (
                <p className="text-sm text-port-warning mt-1">
                  Due: {formatDateNumeric(record.dueDate)}
                </p>
              )}
              {record.nextAction && <p className="text-sm text-gray-400 mt-1">Next: {record.nextAction}</p>}
            </>
          )}

          {type === 'memories' && (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="min-w-0 break-words font-medium text-white"><button className="max-w-full text-left hover:text-port-accent" onClick={readMemory}>{record.title}</button></h2>
                {record.mood && (
                  <span className="px-2 py-0.5 text-xs rounded border bg-pink-500/20 text-pink-400 border-pink-500/30">
                    {record.mood}
                  </span>
                )}
                {isSelected && (
                  <span className="px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase rounded bg-port-accent/20 text-port-accent border border-port-accent/30">
                    Viewing
                  </span>
                )}
              </div>
              <button
                onClick={readMemory}
                className="mt-1 w-full text-left rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
                aria-label={`Read ${record.title || 'memory'}`}
              >
                <span className="text-sm text-gray-400 line-clamp-3 break-words">{transcriptTeaser(record.content)}</span>
                {record.textMatch?.snippet && (
                  <span className="mt-1 block text-sm text-port-text line-clamp-2 break-words">Match in the conversation: {record.textMatch.snippet}</span>
                )}
                <MemoryImagePreview record={record} />
                <span className="mt-2 inline-flex min-h-[44px] items-center gap-1 text-xs text-port-accent">
                  <MessageSquareText size={13} aria-hidden="true" /> Read full entry
                </span>
              </button>
              {record.tags?.length > 0 && (
                <div className="flex gap-1 mt-2 flex-wrap">
                  {record.tags.map((tag, i) => (
                    <span key={i} className="px-2 py-0.5 text-xs rounded bg-port-border/50 text-gray-400">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
            </>
          )}

          <div className="flex items-center gap-2 mt-2 flex-wrap">
            <p className="text-xs text-gray-500">
              {type === 'memories' && record.source === 'chatgpt-import' && (record.sourceUpdatedAt || record.sourceCreatedAt)
                // Imported entries all share the bulk-import updatedAt, so show the
                // original conversation recency instead (matches the list sort order) —
                // but only when a source clock exists; a clockless import falls back to
                // the honest "Updated {import time}" rather than mislabeling it.
                ? `Conversation ${timeAgo(record.sourceUpdatedAt || record.sourceCreatedAt)}`
                : `Updated ${timeAgo(record.updatedAt)}`}
              {record.longestMessageWords > 0 && ` · your longest message: ${formatCount(record.longestMessageWords)} words`}
            </p>
            <CopyableId id={record.id} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AddToThreadButton
            refItem={{
              kind: THREAD_KINDS[type],
              id: record.id,
              label: record.name || record.title || record.id,
            }}
            size="sm"
            ariaLabel={`Add ${record.name || record.title || 'record'} to Brain thread`}
          />
          {type === 'ideas' && <DevelopAsMenu source={{ kind: 'brain.idea', id: record.id }} showLabel triggerClassName="port-btn port-btn-secondary min-h-11 whitespace-nowrap" />}
          {type === 'projects' && (
            <button
              type="button"
              onClick={async () => {
                const GOAL_DESC_LIMIT = 2000;
                const notes = typeof record.notes === 'string' ? record.notes : '';
                if (notes.length > GOAL_DESC_LIMIT) {
                  toast.error(`Cannot copy notes to goal: ${notes.length} characters exceeds the ${GOAL_DESC_LIMIT}-character limit. Opening goal form with title only.`);
                  navigate(`/goals/list?newTitle=${encodeURIComponent(record.name || '')}`);
                  return;
                }
                const created = await createGoal({
                  title: record.name || 'Untitled project',
                  ...(notes ? { description: notes } : {}),
                }).catch(() => null);
                if (created?.id) {
                  toast.success('Goal created from project', {
                    action: { label: 'Open goal', onClick: () => navigate(`/goals/list/${encodeURIComponent(created.id)}`) },
                  });
                }
              }}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded-lg border border-port-border bg-port-bg text-gray-400 hover:text-port-accent hover:border-port-accent/40 transition-colors"
              title="Make a goal"
              aria-label="Make a goal"
            >
              <Target size={14} />
            </button>
          )}
          {(type === 'projects' || type === 'ideas' || type === 'admin') && record.status !== 'done' && (
            <button
              onClick={() => onMarkDone(record)}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-port-success rounded hover:bg-port-success/20"
              title="Mark done" aria-label="Mark done"
            >
              <CheckCircle2 size={14} />
            </button>
          )}
          <button
            onClick={() => onSendToCatalog(record)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-port-accent-2 rounded hover:bg-port-accent-2/20"
            title="Send to Catalog"
            aria-label="Send to Catalog"
          >
            <Library size={14} />
          </button>
          <button
            ref={editRef}
            onClick={() => onEdit(record)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-white rounded hover:bg-port-border/50"
            title="Edit" aria-label="Edit"
          >
            <Edit2 size={14} />
          </button>
          <button
            onClick={() => onRequestDelete(record.id)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-port-error rounded hover:bg-port-error/20"
            title="Delete" aria-label="Delete"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      {confirmingDelete && (
        <InlineConfirmRow
          className="mt-3"
          question="Delete this entry? This cannot be undone."
          confirmTitle="Confirm delete"
          cancelTitle="Cancel delete"
          onConfirm={() => onDelete(record.id)}
          onCancel={onCancelDelete}
        />
      )}
    </div>
  );
}
