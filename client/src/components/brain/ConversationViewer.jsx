import { useState, useEffect, useMemo } from 'react';
import { X, ArrowLeft, Library, Edit2, NotebookPen } from '../icons';
import { Link, useSearchParams } from '../../lib/router/index.js';
import { getChatgptArchive } from '../../services/apiBrain.js';
import { listThreads } from '../../services/apiBrainThreads.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { liveThreadRefs } from '../../lib/threadRefLinks.js';
import Banner from '../ui/Banner';
import BrailleSpinner from '../BrailleSpinner';
import MarkdownOutput from '../cos/MarkdownOutput';
import CopyableId from '../ui/CopyableId';
import ConversationStoryPicker from './ConversationStoryPicker';
import ConversationTranscript from './ConversationTranscript';
import { timeAgo } from '../../lib/formatters';
import { findMatch, queryTerms } from '../../../../server/lib/brain/conversationTextIndex.js';

const THREAD_EVENTS = ['brain:threads:changed'];

// The Writers Room works linked to this memory, by threads of every status.
async function fetchWorks(memoryId) {
  const { threads } = await listThreads({ refKind: 'brain.memory', refId: memoryId, resolve: 'links' }, { silent: true });
  const works = threads.flatMap(liveThreadRefs).filter((ref) => ref.kind === 'work');
  return [...new Map(works.map((ref) => [ref.id, ref])).values()];
}

/**
 * Sidebar preview for handwritten memories and imported conversations. The Memory
 * record stores only a truncated preview in the list card; the complete thread
 * (with inline images and asset links) lives in the import archive or markdown
 * body, rendered in this sidebar preview without a blocking modal.
 */
export default function ConversationViewer({ record, onClose, onEdit, onSendToCatalog, fillHeight = false }) {
  const [archive, setArchive] = useState(null);
  const [loading, setLoading] = useState(record?.source === 'chatgpt-import' && !!record?.sourceRef);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!record || record.source !== 'chatgpt-import' || !record.sourceRef) return;
    let active = true;
    setArchive(null);
    setLoading(true);
    setError(null);
    getChatgptArchive(record.sourceRef, { silent: true })
      .then((data) => { if (active) { setArchive(data); setLoading(false); } })
      .catch((err) => { if (active) { setError(err.message); setLoading(false); } });
    return () => { active = false; };
  }, [record?.source, record?.sourceRef]);

  const messages = Array.isArray(archive?.messages) && archive.messages.length ? archive.messages : null;
  // A search result names the message its words are in, or for a large conversation the words. A named
  // message wins. With neither found, the conversation shows from the top.
  const [params] = useSearchParams();
  const messageId = params.get('message');
  const words = params.get('find');
  const focusId = useMemo(() => {
    const named = messages?.find((message) => message.id === messageId);
    if (named) return named.id;
    const terms = messages && queryTerms(words);
    return terms ? findMatch(messages, terms)?.messageId : undefined;
  }, [messages, messageId, words]);
  const { data: works, loading: worksLoading } = useSocketResource(() => fetchWorks(record.id), {
    events: THREAD_EVENTS, resourceKey: record?.id, enabled: record?.source === 'chatgpt-import',
  });
  const hasWork = works?.length > 0;
  // Set while the messages are chosen: the works the reader showed when the choice began.
  const [choosing, setChoosing] = useState(null);

  if (!record) return null;

  const title = record.title || record.name || 'Untitled entry';
  const content = archive?.transcript || record.content || record.notes || record.context || 'No content yet.';

  return (
    <aside
      aria-label={`Preview: ${title}`}
      className={`bg-port-card border border-port-border rounded-lg flex flex-col w-full overflow-hidden shadow-lg ${fillHeight ? 'h-full min-h-0' : 'lg:sticky lg:top-4 max-h-[85vh] lg:max-h-[calc(100vh-10rem)]'}`}
    >
      {/* Mobile-only back button bar. The message list needs this height; Cancel leads back. */}
      <div className={`px-4 pt-3 pb-0 lg:hidden ${choosing ? 'hidden' : ''}`}>
        <button
          onClick={onClose}
          className="inline-flex items-center gap-1.5 text-xs text-port-accent hover:text-port-text min-h-[44px]"
        >
          <ArrowLeft size={14} aria-hidden="true" /> Back to entries
        </button>
      </div>

      {/* Sidebar header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-port-border bg-port-bg/40 shrink-0">
        <div className="min-w-0 pr-2">
          <div className="flex items-center gap-2">
            <h3 className="font-medium text-port-text truncate" title={title}>{title}</h3>
            {record.mood && (
              <span className="px-2 py-0.5 text-xs rounded border bg-port-accent-2/20 text-port-accent-2 border-port-accent-2/30 shrink-0">
                {record.mood}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {onSendToCatalog && (
            <button
              onClick={() => onSendToCatalog(record)}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-accent-2 rounded hover:bg-port-accent-2/20 transition-colors"
              title="Send to Catalog"
              aria-label="Send to Catalog"
            >
              <Library size={15} />
            </button>
          )}
          {onEdit && (
            <button
              onClick={() => onEdit(record)}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text rounded hover:bg-port-border/50 transition-colors"
              title="Edit"
              aria-label="Edit"
            >
              <Edit2 size={15} />
            </button>
          )}
          <button
            onClick={onClose}
            className="text-port-text-muted hover:text-port-text flex-shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center rounded hover:bg-port-border/30 transition-colors"
            aria-label="Close entry reader"
            title="Close preview"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      {/* Metadata strip */}
      {!choosing && (record.tags?.length > 0 || record.updatedAt || record.sourceUpdatedAt || record.sourceCreatedAt || record.id) && (
        <div className="px-4 py-2 border-b border-port-border/50 bg-port-bg/20 text-xs text-port-text-muted flex flex-wrap items-center gap-2 shrink-0">
          {(record.updatedAt || record.sourceUpdatedAt || record.sourceCreatedAt) && (
            <span>
              {record.source === 'chatgpt-import' && (record.sourceUpdatedAt || record.sourceCreatedAt)
                ? `Conversation ${timeAgo(record.sourceUpdatedAt || record.sourceCreatedAt)}`
                : `Updated ${timeAgo(record.updatedAt)}`}
            </span>
          )}
          {record.id && <CopyableId id={record.id} />}
          {record.tags?.map((tag, i) => (
            <span key={i} className="px-2 py-0.5 rounded bg-port-border/50 text-port-text">
              {tag}
            </span>
          ))}
        </div>
      )}

      {/* The story in this conversation */}
      {!worksLoading && !choosing && (hasWork || messages) && (
        <div className="px-4 py-2 border-b border-port-border/50 flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0">
          {hasWork && (
            <p className="min-w-0 flex-1 text-sm text-port-text-muted break-words">
              In the Writers Room:{' '}
              {works.map((work, index) => (
                <span key={work.id}>
                  {index > 0 && ', '}
                  <Link to={`/writers-room/works/${encodeURIComponent(work.id)}`} className="text-port-accent hover:underline">{work.label || work.id}</Link>
                </span>
              ))}
            </p>
          )}
          {messages && (
            <button type="button" onClick={() => setChoosing((works ?? []).map((work) => work.id))} className={`port-btn ${hasWork ? 'port-btn-secondary' : 'port-btn-tint'}`}>
              <NotebookPen size={14} aria-hidden="true" /> {hasWork ? 'Start another work' : 'Open in Writers Room'}
            </button>
          )}
        </div>
      )}

      {choosing ? (
        <ConversationStoryPicker
          memoryId={record.id}
          messages={messages}
          besides={choosing}
          onCancel={() => setChoosing(null)}
        />
      ) : (
        <div className="relative min-h-0 flex-1 overflow-y-auto p-4 sm:p-6 break-words space-y-4">
          {loading && (
            <div className="text-center py-12 text-port-text-muted">
              <BrailleSpinner /> Loading conversation…
            </div>
          )}
          {error && (
            <Banner tone="error" size="sm">
              Couldn't load the full transcript ({error}). Showing the preview instead.
            </Banner>
          )}
          {!loading && (focusId
            ? <ConversationTranscript messages={messages} focusId={focusId} />
            : <MarkdownOutput content={content} />)}
        </div>
      )}
    </aside>
  );
}
