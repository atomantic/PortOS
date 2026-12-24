import { useEffect, useState } from 'react';
import { Check, Clock } from '../icons';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog';
import { useAnnotationMap } from '../../hooks/useMediaAnnotations';
import { CREATIVE_ANNOTATION_KINDS, writersRoomDraftAnnotationKey } from '../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../media/CreativeRating';
import RatingFilterChips from '../media/RatingFilterChips';

const DRAFT_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.writersRoomDraft];

// WorkEditorVersions — the Versions drawer body for WorkEditor: the draft
// version list with the referenced-ingredient chips under each row.
// Extracted from WorkEditor (#3387). Each version takes a good/bad rating and
// a note, and the list can be narrowed to good or bad versions. A rating belongs
// to the version, so the active version keeps it while it is edited.
export default function WorkEditorVersions({ work, dirty, pending = false, disabled = false, onSwitch }) {
  const drafts = (work.drafts || []).slice().reverse();

  // Resolve referenced ingredient ids (stored per draft version) into display
  // names from the work's linked catalog cast. Only fetch when at least one
  // version actually carries refs — most works have none and we shouldn't hit
  // the catalog for them. The map is id → name; ids that no longer resolve
  // (unlinked since the version was saved) fall back to a short id chip.
  const hasRefs = drafts.some((d) => Array.isArray(d.referencedIngredientIds) && d.referencedIngredientIds.length > 0);
  const [nameById, setNameById] = useState({});
  const [rating, setRating] = useState(null);
  const ratings = useAnnotationMap({ kinds: DRAFT_RATING_KINDS });
  const keyFor = (draft) => writersRoomDraftAnnotationKey(work.id, draft.id);
  const shownDrafts = rating ? drafts.filter((d) => ratings.annotations[keyFor(d)]?.rating === rating) : drafts;
  useEffect(() => {
    if (!hasRefs || !work.id) return undefined;
    let cancelled = false;
    listCatalogIngredientsForRef('work', work.id, { silent: true })
      .then((rows) => {
        if (cancelled) return;
        const map = {};
        for (const row of rows || []) {
          const ing = row?.ingredient;
          if (ing?.id) map[ing.id] = ing.name || ing.id;
        }
        setNameById(map);
      })
      .catch(() => { if (!cancelled) setNameById({}); });
    return () => { cancelled = true; };
  }, [hasRefs, work.id]);

  if (drafts.length === 0) {
    return <div className="text-xs text-port-text-muted italic">No versions yet. Click Snapshot in the header to create one.</div>;
  }
  return (
    <>
      {pending && <div role="status">Switching draft…</div>}
      {dirty && (
        <div className="mb-2 px-2 py-1.5 text-[11px] border border-port-warning/40 bg-port-warning/5 text-port-warning rounded">
          Save or snapshot before switching versions — unsaved edits will be lost.
        </div>
      )}
      <div className="mb-2 flex items-center gap-1" role="group" aria-label="Filter by rating">
        <RatingFilterChips value={rating} onChange={setRating} />
      </div>
      {shownDrafts.length === 0 && <p className="text-xs text-port-text-muted italic">No versions rated {rating} yet.</p>}
      <ul className="space-y-1 text-xs">
        {shownDrafts.map((draft) => {
          const isActive = draft.id === work.activeDraftVersionId;
          const refIds = Array.isArray(draft.referencedIngredientIds) ? draft.referencedIngredientIds : [];
          return (
            <li key={draft.id} className="flex flex-wrap items-center gap-1">
              <button
                onClick={() => onSwitch(draft.id)}
                disabled={isActive || dirty || pending || disabled}
                className={`flex-1 min-w-0 flex items-center justify-between gap-2 px-2 py-1.5 rounded text-left ${
                  isActive ? 'bg-port-accent/20 text-port-accent cursor-default' : 'text-port-text-muted hover:bg-port-bg hover:text-port-text'
                }`}
              >
                <span className="flex items-center gap-2 truncate">
                  {isActive ? <Check size={11} /> : <Clock size={11} />}
                  {draft.label}
                </span>
                <span className="text-[10px] text-port-text-muted">{draft.wordCount}w</span>
              </button>
              <CreativeRating annotationKey={keyFor(draft)} annotations={ratings.annotations}
                onUpdate={ratings.updateAnnotation} label={draft.label} />
              {refIds.length > 0 && (
                <div className="basis-full flex flex-wrap gap-1 px-2 pt-1 pb-0.5">
                  {refIds.map((id) => (
                    <span
                      key={id}
                      className="px-1.5 py-0.5 rounded bg-port-bg border border-port-border text-[10px] text-port-text-muted truncate max-w-[10rem]"
                      title={nameById[id] || id}
                    >
                      {nameById[id] || `${id.slice(0, 12)}…`}
                    </span>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
