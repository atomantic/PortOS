import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useCallback, useId, useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Loader2, Save } from '../icons';
import { EXPLORE_KINDS, EXPLORE_KIND_IDS } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { createCatalogIngredient, setCatalogIngredientPortrait } from '../../services/apiCatalog';
import { listUniverseNames } from '../../services/apiUniverseBuilder';
import useListResource from '../../hooks/useListResource';
import useMounted from '../../hooks/useMounted';
import { sortByLabel } from '../../lib/sortByLabel.js';
import { detailTabPath, libraryForType } from '../../lib/creativeLibraries';
import { useCatalogTypes } from '../../hooks/useCatalogTypes.jsx';
import ListLoadError from '../ui/ListLoadError';
import FormAlert from '../ui/FormAlert';
import toast from '../ui/Toast';
import { exploreFieldClass, explorePrimaryClass } from './ExplorerParts';

const DESCRIPTION_LIMIT = 4000;

// Keep the picked option: a catalog record of the explored kind with this
// image as its portrait. A cast member opens on Sheets, where the standard
// character sheet renders from that portrait.
export default function ExplorerSaveForm({ node, kind, onCancel }) {
  const id = useId();
  const navigate = useNavigate();
  const mounted = useMounted();
  const { getType } = useCatalogTypes();
  const [saveKind, setSaveKind] = useState(kind);
  const [name, setName] = useState(node.castSheet?.name || '');
  const [description, setDescription] = useState([node.idea, node.variation].filter(Boolean).join('\n\n'));
  const [universeId, setUniverseId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fetchUniverses = useCallback(() => listUniverseNames({ silent: true }), []);
  const universes = useListResource(fetchUniverses);

  const overLimit = isTextOverLimit(description, DESCRIPTION_LIMIT);
  const save = async (event) => {
    event.preventDefault();
    if (saving || !name.trim() || overLimit) return;
    setSaving(true); setError('');
    const type = EXPLORE_KINDS[saveKind].type;
    const contentKey = getType(type)?.primaryContentKey || 'description';
    try {
      const created = await createCatalogIngredient({
        type, name: name.trim(), tags: [],
        payload: description.trim() ? { [contentKey]: description.trim() } : {},
        ...(universeId ? { universeId } : {}),
      }, { silent: true });
      // The record exists from here on: a portrait failure still opens it, and says why.
      const portraitError = await setCatalogIngredientPortrait(created.id, { mediaKey: node.filename }, { silent: true })
        .then(() => null, (err) => err);
      if (portraitError) toast.error(`Saved "${created.name}", but the image was not attached: ${portraitError.message}`);
      else toast.success(`Saved "${created.name}" to the catalog`);
      const library = libraryForType(type);
      navigate(detailTabPath(library, created.id, type === 'character' && !portraitError ? 'sheets' : null));
    } catch (err) {
      if (mounted.current) { setError(err.message || 'Could not save to the catalog'); setSaving(false); }
    }
  };

  return (
    <form onSubmit={save} aria-describedby={error ? `${id}-error` : undefined} className="space-y-2 rounded-2xl border border-port-border bg-port-card p-2">
      <div className="grid grid-cols-[1fr_8.5rem] gap-2">
        <div>
          <input id={`${id}-name`} aria-label="Name" placeholder="Name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} className={exploreFieldClass} />
        </div>
        <div>
          <select id={`${id}-kind`} aria-label="Save as" value={saveKind} onChange={(e) => setSaveKind(e.target.value)} className={exploreFieldClass}>
            {EXPLORE_KIND_IDS.map((key) => <option key={key} value={key}>{EXPLORE_KINDS[key].label}</option>)}
          </select>
        </div>
      </div>
      <div>
        <LimitedTextarea id={`${id}-description`} aria-label="Description" placeholder="Description" rows={3} value={description} limit={DESCRIPTION_LIMIT} onChange={(e) => setDescription(e.target.value)} className={exploreFieldClass} />
      </div>
      <div>
        <select id={`${id}-universe`} aria-label="Universe" value={universeId} onChange={(e) => setUniverseId(e.target.value)} className={`${exploreFieldClass} sm:max-w-sm`}>
          <option value="">No universe</option>
          {sortByLabel(universes.items, (u) => u.name || '').map((u) => <option key={u.id} value={u.id}>{u.name || '(untitled universe)'}</option>)}
        </select>
        {universes.state === 'error' && <ListLoadError what="universes" error={universes.error} onRetry={universes.retry} className="mt-2" />}
      </div>
      <FormAlert id={`${id}-error`} as="p" className="text-sm text-port-error">{error}</FormAlert>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving || !name.trim() || overLimit} className={explorePrimaryClass}>
          {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />} Save
        </button>
        <button type="button" onClick={onCancel} className="min-h-11 px-3 text-sm text-gray-400 hover:text-white">Cancel</button>
      </div>
    </form>
  );
}
