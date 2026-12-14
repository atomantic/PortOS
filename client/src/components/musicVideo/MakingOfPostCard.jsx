import { useEffect, useId, useMemo, useRef, useState } from 'react';
import MakingOfPostEditForm from './makingOf/MakingOfPostEditForm.jsx';
import MakingOfPostHeader from './makingOf/MakingOfPostHeader.jsx';
import MakingOfStagedPool from './makingOf/MakingOfStagedPool.jsx';
import MakingOfThreadParts from './makingOf/MakingOfThreadParts.jsx';
import MakingOfXDraftSection from './makingOf/MakingOfXDraftSection.jsx';
import {
  MAKING_OF_X_PLATFORMS,
  buildMakingOfVideoLinkPost,
  isMakingOfMediaItem,
  resolveMakingOfPostParts,
} from '../../../../server/lib/musicVideo/musicVideoMakingOfStoryShared.js';

function resolvePostMedia(post, items) {
  const itemsById = new Map(items.map((entry) => [entry.id, entry]));
  const attachedIds = new Set(post.itemIds);
  const attachedItems = (post.itemIds || []).map((id) => itemsById.get(id)).filter(Boolean);
  const availableItems = items.filter((entry) => !attachedIds.has(entry.id));
  const stagedMediaItems = attachedItems.filter(isMakingOfMediaItem);
  const otherMediaItems = availableItems.filter(isMakingOfMediaItem);
  const resolvedParts = resolveMakingOfPostParts(post, items);

  // Map each itemId → 1-based part numbers where it is attached so the bank strip shows assignments.
  const partBadgesByItemId = new Map();
  for (const part of resolvedParts) {
    for (const item of part.items) {
      if (!partBadgesByItemId.has(item.id)) partBadgesByItemId.set(item.id, []);
      partBadgesByItemId.get(item.id).push(part.index + 1);
    }
  }

  return { attachedItems, availableItems, stagedMediaItems, otherMediaItems, resolvedParts, partBadgesByItemId };
}

export default function MakingOfPostCard({
  post,
  items,
  busy,
  projectName = '',
  publishedVideoXUrl = '',
  defaultEditing = false,
  xDraft = null,
  xDraftBusy = null,
  xDraftProgress = null,
  xDraftError = null,
  onPrepareXDraft,
  onDiscardXDraft,
  onUpdate,
  onDelete,
  onOpenPreview,
  onEditItem,
}) {
  const contentId = useId();
  const [editing, setEditing] = useState(defaultEditing);
  const isPosted = post.status === 'posted';
  // Posted/done cards start collapsed so staged drafts stay front and center,
  // and fold automatically as soon as a card is marked posted.
  const [open, setOpen] = useState(() => defaultEditing || !isPosted);
  const wasPosted = useRef(isPosted);
  useEffect(() => {
    if (isPosted && !wasPosted.current) setOpen(false);
    wasPosted.current = isPosted;
  }, [isPosted]);

  const [pendingConfirm, setPendingConfirm] = useState(null);
  const [includeVideoLinkOverride, setIncludeVideoLinkOverride] = useState(null);
  const [recordUrlDraft, setRecordUrlDraft] = useState('');
  const includeVideoLink = includeVideoLinkOverride ?? Boolean(publishedVideoXUrl);

  const {
    attachedItems, availableItems, stagedMediaItems, otherMediaItems, resolvedParts, partBadgesByItemId,
  } = useMemo(() => resolvePostMedia(post, items), [post, items]);

  const canFillX = MAKING_OF_X_PLATFORMS.has(post.platform) && typeof onPrepareXDraft === 'function';
  const appendableVideoLinkText = useMemo(() => {
    if (!canFillX || !publishedVideoXUrl) return null;
    const url = publishedVideoXUrl.trim();
    if (resolvedParts.some((part) => part.text.includes(url))) return null;
    return buildMakingOfVideoLinkPost(projectName, publishedVideoXUrl);
  }, [canFillX, projectName, publishedVideoXUrl, resolvedParts]);
  const willAppendVideoLink = Boolean(appendableVideoLinkText && includeVideoLink);
  const fill = (again) => onPrepareXDraft(post.id, {
    ...(willAppendVideoLink ? { includeVideoLink: true } : {}),
    ...(again ? { again: true } : {}),
  });

  const updatePost = (patch) => onUpdate(post.id, patch);

  const startEdit = () => {
    setPendingConfirm(null);
    setOpen(true);
    setEditing(true);
  };

  return (
    <article data-fold className="min-w-0 rounded-lg border border-port-border bg-port-card p-3 space-y-3">
      {editing ? (
        <MakingOfPostEditForm post={post} busy={busy} updatePost={updatePost} onClose={() => setEditing(false)} />
      ) : (
        <MakingOfPostHeader
          post={post}
          items={items}
          busy={busy}
          isPosted={isPosted}
          open={open}
          contentId={contentId}
          onToggle={() => setOpen((value) => !value)}
          onEdit={startEdit}
          partCount={resolvedParts.length}
          attachedCount={attachedItems.length}
          xDraft={xDraft}
          xDraftBusy={xDraftBusy}
          fillDisabled={busy || !!xDraftBusy || resolvedParts.length === 0}
          onFill={canFillX ? fill : null}
          pendingConfirm={pendingConfirm}
          onConfirmChange={setPendingConfirm}
          updatePost={updatePost}
          onDelete={onDelete}
        >
          <MakingOfXDraftSection
            post={post}
            busy={busy}
            isPosted={isPosted}
            xDraft={xDraft}
            xDraftBusy={xDraftBusy}
            xDraftProgress={xDraftProgress}
            xDraftError={xDraftError}
            onDiscardXDraft={onDiscardXDraft}
            showVideoLinkToggle={Boolean(appendableVideoLinkText)}
            publishedVideoXUrl={publishedVideoXUrl}
            includeVideoLink={includeVideoLink}
            onIncludeVideoLinkChange={setIncludeVideoLinkOverride}
            recordUrlDraft={recordUrlDraft}
            setRecordUrlDraft={setRecordUrlDraft}
            pendingConfirm={pendingConfirm}
            onConfirmChange={setPendingConfirm}
            updatePost={updatePost}
          />
          <MakingOfThreadParts
            post={post}
            items={items}
            busy={busy}
            stagedMediaItems={stagedMediaItems}
            otherMediaItems={otherMediaItems}
            resolvedParts={resolvedParts}
            closingVideoLinkText={willAppendVideoLink ? appendableVideoLinkText : null}
            updatePost={updatePost}
            onOpenPreview={onOpenPreview}
          />
        </MakingOfPostHeader>
      )}
      {(editing || open) && (
        <MakingOfStagedPool
          post={post}
          busy={busy}
          attachedItems={attachedItems}
          availableItems={availableItems}
          partBadgesByItemId={partBadgesByItemId}
          updatePost={updatePost}
          onOpenPreview={onOpenPreview}
          onEditItem={onEditItem}
        />
      )}
    </article>
  );
}
