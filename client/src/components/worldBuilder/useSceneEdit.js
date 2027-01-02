import { useState } from 'react';
import useAsyncAction from '../../hooks/useAsyncAction';
import { getWorldScene } from '../../services/apiWorldBuilder.js';

// Two reads of world.json hold the same part when they print the same: the server writes its fields in one order.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One part of the scene edited by hand. `stored(scene)` reads that part, `draft` holds the unsaved edits or null:
 * the page's own fields and `from`, the stored part they started from. `send(draft, revision, scene)` saves them onto
 * that scene's revision and answers `{ saved, findings, scene }`. `resave` is the page's fields for saving with
 * nothing edited, for a page that offers it.
 */
export function useSceneEdit({ project, scene, updateData, stored, draft, setDraft, send, resave, errorMessage }) {
  const [findings, setFindings] = useState([]);
  // The scene moving on under the edits (another part of it changed) keeps them; the edited part itself changing asks.
  const conflict = draft !== null && !same(draft.from, stored(scene));
  const [save, saving] = useAsyncAction(async () => {
    const sent = draft ?? { from: stored(scene), ...resave };
    const result = await send(sent, scene.revision, scene).catch(async (refusal) => {
      if (refusal?.code !== 'WORLD_SCENE_CHANGED') throw refusal;
      const now = await getWorldScene(project.id, { silent: true });
      updateData(now, { reconcilePending: true });
      return same(sent.from, stored(now)) ? send(sent, now.revision, now) : null;
    });
    if (!result) return;
    // Findings of an edit that was saved are the scene's own, which the page shows.
    setFindings(result.saved ? [] : result.findings || []);
    updateData(result.scene, { reconcilePending: true });
    // Edits made since on a tab opened again meanwhile stay, now started from what was saved.
    if (result.saved) setDraft((current) => (current === draft ? null : current && { ...current, from: stored(result.scene) }));
  }, { errorMessage });
  const change = (next) => { setDraft(next); setFindings([]); };
  return {
    open: draft !== null, findings, conflict, save, saving, change,
    keep: () => setDraft((current) => ({ ...current, from: stored(scene) })),
    discard: () => change(null),
  };
}
