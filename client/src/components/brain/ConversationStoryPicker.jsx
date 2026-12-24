/** ConversationStoryPicker — choose which messages of an imported conversation are the story, and open them as a Writers Room work. */

import { useEffect, useMemo, useRef, useState } from 'react';
import { NotebookPen } from '../icons';
import { useNavigate } from '../../lib/router/index.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { defaultStorySide, storyMessages, writingOf } from '../../lib/conversationStory.js';
import { formatCount } from '../../lib/formatters';
import { pluralize } from '../../lib/textUtils.js';
import { openConversationStory } from '../../services/apiBrain.js';
import toast from '../ui/Toast';

const wordCount = (n) => pluralize(n, 'word', 'words', formatCount);
const REPEAT_LABEL = { later: 'an earlier version of a later message', earlier: 'repeats a part of an earlier message' };

// Says whose text is chosen and what stays behind, so a wrong first choice shows next to the button.
function summaryOf(rows, picked) {
  const chosen = rows.filter((row) => picked.has(row.id));
  if (!chosen.length) return 'Choose at least one message.';
  const isYou = (row) => row.role === 'user';
  const words = (list) => wordCount(list.reduce((sum, row) => sum + row.words, 0));
  const by = chosen.every(isYou) ? 'you' : chosen.some(isYou) ? 'you and ChatGPT' : 'ChatGPT';
  const left = rows.filter((row) => !picked.has(row.id) && (by === 'you and ChatGPT' || isYou(row) === (by === 'you')));
  return `${words(chosen)} in ${pluralize(chosen.length, 'message')} by ${by}.${left.length ? ` Not chosen: ${left.length} more by ${by}, ${words(left)}.` : ''}`;
}

export default function ConversationStoryPicker({ memoryId, messages, besides, onCancel }) {
  const navigate = useNavigate();
  const rows = useMemo(() => storyMessages(messages), [messages]);
  const [picked, setPicked] = useState(() => new Set(writingOf(rows, defaultStorySide(rows))));
  // In a long conversation the first chosen message can be far below the top.
  const listRef = useRef(null);
  useEffect(() => { listRef.current?.querySelector('input:checked')?.closest('li').scrollIntoView?.({ block: 'nearest' }); }, []);

  const toggle = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const [open, opening] = useAsyncAction(async () => {
    const messageIds = rows.filter((row) => picked.has(row.id)).map((row) => row.id);
    const { work, openPath, created } = await openConversationStory(memoryId, { messageIds, besides }, { silent: true });
    if (!created) toast(`This conversation already has a work. Opened "${work.title}" instead of a second one.`);
    navigate(openPath);
  }, { errorMessage: 'Could not open the story' });

  return (
    <section aria-label="Choose the story" className="min-h-0 flex-1 flex flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto lg:[--port-sticky-top-offset:8rem]">
        <div className="px-4 py-3 space-y-2 border-b border-port-border lg:sticky lg:top-0 lg:z-10 lg:bg-port-card">
          <h4 className="text-sm font-medium text-port-text">Which messages are the story?</h4>
          <p className="text-xs text-port-text-muted">The draft gets the full text of each one, unchanged and in this order.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setPicked(new Set(writingOf(rows, 'user')))}>Your writing</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setPicked(new Set(writingOf(rows, 'assistant')))}>ChatGPT's</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setPicked(new Set())}>None</button>
          </div>
        </div>
        <ul ref={listRef} className="divide-y divide-port-border">
          {rows.map((row) => (
            <li key={row.id}>
              <label className={`flex gap-3 px-4 py-3 cursor-pointer hover:bg-port-border/30 ${picked.has(row.id) ? 'bg-port-accent/10' : ''}`}>
                <input type="checkbox" checked={picked.has(row.id)} onChange={() => toggle(row.id)} className="mt-0.5 h-4 w-4 shrink-0 accent-port-accent" />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs text-port-text-muted">
                    <span className="font-medium text-port-text">{row.role === 'user' ? 'You' : 'ChatGPT'}</span>
                    {` · ${wordCount(row.words)}`}
                    {row.repeats && ` · ${REPEAT_LABEL[row.repeats]}`}
                  </span>
                  <span className="mt-0.5 text-sm text-port-text line-clamp-2 break-words">{row.text.slice(0, 300)}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 border-t border-port-border shrink-0">
        <p role="status" className="text-xs text-port-text-muted">{summaryOf(rows, picked)}</p>
        <div className="flex gap-2">
          <button type="button" className="port-btn port-btn-secondary" onClick={onCancel} disabled={opening}>Cancel</button>
          <button type="button" className="port-btn port-btn-primary" onClick={open} disabled={opening || !picked.size}>
            <NotebookPen size={14} aria-hidden="true" /> {opening ? 'Opening…' : 'Open in Writers Room'}
          </button>
        </div>
      </div>
    </section>
  );
}
