// Visual picker over paginated local image metadata. Search, collection/universe
// scope and type filters run before server paging; global facets keep older
// images discoverable. onSelect receives the normalized media item.
//
// Two dropdowns narrow the grid further: a grouped Universe/Collection scope
// and an entry Type. Both AND-combine with the text query.
//
// With `allowUpload`, a header "Upload" button lets the user pick a file off
// disk: it's saved into the gallery via POST /api/image-gen/upload (so the
// stored `/data/images/<f>` URL syncs to peers, unlike a generic upload) and
// then selected exactly like a gallery image — the same source-image flow the
// image→3D page feeds to createImageTo3dModel. Hosts get one modal for both
// "reuse an image" and "upload a new one" instead of a separate file `<input>`
// beside the picker. Uploads have no default file-size limit.
//
// Source tabs: Gallery (above), Catalog (ingredient portraits, references and sheets) and Mood
// Boards (a board's still pins and poster). Every source emits the same normalized item through
// `onSelect`, so hosts need no source awareness. `excluded` lists filenames the host already holds;
// the Catalog and Mood Boards panes show them as "Already added" and refuse them. Upload belongs to
// the Gallery tab. No external/web search (deliberate, see plan).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import GalleryPickerShell from '../media/GalleryPickerShell';
import CatalogPickerPane from '../media/CatalogPickerPane';
import MoodBoardPickerPane from '../media/MoodBoardPickerPane';
import TabPills from '../ui/TabPills';
import { normalizeImage } from '../media/normalize';
import { listImageGalleryFacets, uploadGalleryImage } from '../../services/apiImageVideo';
import { listUniverseNames } from '../../services/apiUniverseBuilder';

import {
  validateImageFile, UPLOAD_IMAGE_ACCEPT,
} from '../../lib/fileUpload';
import { useGalleryPage } from '../../hooks/useGalleryPage';
import { humanizeCategory } from '../../lib/universeBuilderShared';
import toast from '../ui/Toast';

const SOURCE_TABS = [
  { id: 'gallery', label: 'Gallery' },
  { id: 'catalog', label: 'Catalog' },
  { id: 'mood-boards', label: 'Mood Boards' },
];
const SOURCE_TAB_PREFIX = 'gallery-picker-source';
const SOURCE_COPY = {
  gallery: { title: 'Pick from gallery', ariaLabel: 'Pick an image from your gallery' },
  catalog: { title: 'Pick from catalog', ariaLabel: 'Pick an image from your catalog' },
  'mood-boards': { title: 'Pick from mood boards', ariaLabel: 'Pick an image from a mood board' },
};

// Scope-select values are prefixed so one <select> can carry both option kinds.
const UNI_PREFIX = 'uni:';
const COL_PREFIX = 'col:';
// The type select spans two independent vocabularies — `entryCategory` is a
// user-authored bucket key, `entryKind` is the fixed canon/variation/sheet
// stage. They can collide (a category literally keyed `canon`), so options are
// prefixed by which field they filter and grouped so the two "Canon" rows are
// still distinguishable in the list.
const CAT_PREFIX = 'cat:';
const KIND_PREFIX = 'kind:';
// A collection stores membership as `{ kind, ref }` (server/lib/mediaItemKey.js),
// which serializes to the same `<kind>:<ref>` string `normalizeImage` puts on
// `item.key` — so membership is a set lookup, not a filename comparison.
const byLabel = (a, b) => a.label.localeCompare(b.label);
// Image sidecars are unvalidated JSON on disk and arrive from peers, so a
// non-string `entryCategory` / `universeName` is representable. Everything
// downstream here calls string methods (humanizeCategory, localeCompare), so a
// bad value drops the option rather than throwing during render.
const asText = (value) => (typeof value === 'string' && value.trim() ? value : null);

// `moodBoardId` opens the picker on the Mood Boards tab with that board selected (a record linked to a board starts there).
export default function GalleryImagePicker({
  open, onClose, onSelect, allowUpload = false, maxBytes = Infinity, excluded = [], moodBoardId = null,
  // `multiple` keeps the picker open: each image is handed to `onSelect`, which resolves truthy once
  // the host has taken it (a no-op counts) and falsy on failure. Only a taken image shows as picked;
  // a failed one can be picked again, and `excluded` images cannot be picked from any source.
  multiple = false,
}) {
  const startSource = moodBoardId ? 'mood-boards' : 'gallery';
  const [source, setSource] = useState(startSource);
  const [facets, setFacets] = useState({ universes: [], categories: [], kinds: [], collections: [] });
  const [uploading, setUploading] = useState(false);
  const [query, setQuery] = useState('');
  const [universes, setUniverses] = useState([]);
  // '' = All. Otherwise `uni:<id>` or `col:<id>`.
  const [scope, setScope] = useState('');
  const [type, setType] = useState('');
  // Bumped on every open/close transition — and on unmount, for a host that
  // tears the picker down instead of toggling `open` — so an async upload can
  // tell whether the picker session it started in is still the current one.
  const sessionRef = useRef(0);
  const [picked, setPicked] = useState(() => new Set());
  // Images handed to the host and not yet answered, so a second click cannot send one twice.
  const inFlightRef = useRef(new Set());
  const handleSelectCard = useCallback(async (item) => {
    if (multiple) {
      const key = item?.filename;
      if (!key || picked.has(key) || excluded.includes(key) || inFlightRef.current.has(key)) return;
      const session = sessionRef.current;
      inFlightRef.current.add(key);
      const taken = await Promise.resolve(onSelect?.(item)).catch(() => false);
      // A picker closed or reopened meanwhile starts clean; its old answer marks nothing.
      if (sessionRef.current !== session) return;
      inFlightRef.current.delete(key);
      if (taken) setPicked((prev) => new Set(prev).add(key));
      return;
    }
    onSelect?.(item);
    onClose?.();
  }, [multiple, picked, excluded, onClose, onSelect]);
  useEffect(() => {
    sessionRef.current += 1;
    setPicked(new Set());
    inFlightRef.current = new Set();
    return () => { sessionRef.current += 1; };
  }, [open]);
  const held = multiple ? [...excluded, ...picked] : excluded;

  const page = useGalleryPage({ q: query, hidden: false,
    universeId: scope.startsWith(UNI_PREFIX) ? scope.slice(UNI_PREFIX.length) : undefined,
    collectionId: scope.startsWith(COL_PREFIX) ? scope.slice(COL_PREFIX.length) : undefined,
    entryCategory: type.startsWith(CAT_PREFIX) ? type.slice(CAT_PREFIX.length) : undefined,
    entryKind: type.startsWith(KIND_PREFIX) ? type.slice(KIND_PREFIX.length) : undefined,
  }, { enabled: open && source === 'gallery' });
  const items = useMemo(() => page.items.map(normalizeImage), [page.items]);
  useEffect(() => {
    if (!open) { setSource(startSource); setQuery(''); setScope(''); setType(''); setFacets({ universes: [], categories: [], kinds: [], collections: [] }); setUniverses([]); return; }
    let cancelled = false;
    listImageGalleryFacets({ silent: true }).then(value => { if (!cancelled) setFacets(value); })
      .catch(() => { if (!cancelled) toast.error('Could not load gallery filters'); });
    listUniverseNames({ silent: true }).then(value => { if (!cancelled) setUniverses(value); }).catch(() => {});
    return () => { cancelled = true; };
  }, [open, startSource]);
  const universeOptions = useMemo(() => facets.universes.map(u => ({ value: `${UNI_PREFIX}${u.id}`,
    label: asText(universes.find(v => v.id === u.id)?.name) || u.name || u.id })).sort(byLabel), [facets, universes]);
  const collectionOptions = useMemo(() => facets.collections.map(c => ({ value: `${COL_PREFIX}${c.id}`, label: asText(c.name) || c.id })).sort(byLabel), [facets]);
  const categoryOptions = useMemo(() => facets.categories.map(value => ({ value: `${CAT_PREFIX}${value}`, label: humanizeCategory(value) })).sort(byLabel), [facets]);
  const kindOptions = useMemo(() => facets.kinds.map(value => ({ value: `${KIND_PREFIX}${value}`, label: humanizeCategory(value) })).sort(byLabel), [facets]);

  // Upload a file off disk into the gallery, then select it like any gallery
  // image. Saving goes through the peer-syncable `/data/images/` upload so the
  // resulting `filename` resolves for createImageTo3dModel — and so a host that
  // stores the returned URL on a record (album cover, artist portrait, author
  // headshot) gets bytes that actually transfer to federated peers (issue #1327).
  const handleUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    // Validate the format as well as the input's accept hint.
    const invalid = validateImageFile(file, maxBytes);
    if (invalid) { toast.error(invalid); return; }
    const session = sessionRef.current;
    setUploading(true);
    const saved = await uploadGalleryImage(file, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Upload failed');
      return null;
    });
    setUploading(false);
    if (!saved?.filename) return;
    // The host may have dismissed the picker (Esc / backdrop / X) while the read
    // + POST were in flight and moved on to a different record. Selecting now
    // would write this image onto whatever the host has open instead — so the
    // upload stays in the gallery, but nothing is picked.
    if (sessionRef.current !== session) return;
    handleSelectCard(normalizeImage({ filename: saved.filename, path: saved.path }));
  };

  // A catalog or mood-board pick has no gallery record; normalize it to the same item shape.
  // A mood-board pick also names its board and full caption, so a host can tell it from a gallery pick.
  const handleSourcePick = ({ filename, label, caption, moodBoardId: boardId }) => handleSelectCard({
    ...normalizeImage({ filename, prompt: label }), ...(boardId ? { caption, moodBoardId: boardId } : {}),
  });

  const filters = (
    <>
      {(universeOptions.length > 0 || collectionOptions.length > 0) && (
        <div className="sm:w-44">
          <label htmlFor="gallery-picker-scope" className="sr-only">Filter by universe or collection</label>
          <select
            id="gallery-picker-scope"
            value={scope}
            onChange={(e) => setScope(e.target.value)}
            className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-xs text-white focus:outline-hidden focus:border-port-accent"
          >
            <option value="">All universes &amp; collections</option>
            {universeOptions.length > 0 && (
              <optgroup label="Universes">
                {universeOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
            )}
            {collectionOptions.length > 0 && (
              <optgroup label="Collections">
                {collectionOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
            )}
          </select>
        </div>
      )}
      {(categoryOptions.length > 0 || kindOptions.length > 0) && (
        <div className="sm:w-36">
          <label htmlFor="gallery-picker-type" className="sr-only">Filter by type</label>
          <select
            id="gallery-picker-type"
            value={type}
            onChange={(e) => setType(e.target.value)}
            className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-xs text-white focus:outline-hidden focus:border-port-accent"
          >
            <option value="">All types</option>
            {categoryOptions.length > 0 && (
              <optgroup label="Categories">
                {categoryOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
            )}
            {kindOptions.length > 0 && (
              <optgroup label="Entry kinds">
                {kindOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
            )}
          </select>
        </div>
      )}
    </>
  );

  return (
    <GalleryPickerShell
      open={open}
      onClose={onClose}
      title={SOURCE_COPY[source].title}
      ariaLabel={SOURCE_COPY[source].ariaLabel}
      sourceTabs={<TabPills tabs={SOURCE_TABS} activeTab={source} onChange={setSource} size="sm" ariaLabel="Image source" controlsIdPrefix={SOURCE_TAB_PREFIX} />}
      tabPanel={{ prefix: SOURCE_TAB_PREFIX, tabId: source }}
      body={source === 'catalog' ? <CatalogPickerPane excluded={held} onPick={handleSourcePick} />
        : source === 'mood-boards' ? <MoodBoardPickerPane excluded={held} onPick={handleSourcePick} initialBoardId={moodBoardId} /> : null}
      searchId="gallery-picker-search"
      searchLabel="Search gallery"
      searchPlaceholder="Search prompt, model, seed, LoRA…"
      query={query}
      onQueryChange={setQuery}
      upload={allowUpload && source === 'gallery' ? {
        accept: UPLOAD_IMAGE_ACCEPT, onChange: handleUpload, uploading,
        label: 'Upload to gallery', title: 'Upload an image to your gallery and select it',
      } : null}
      filters={filters}
      items={items}
      loading={page.loading}
      loadingText="Loading gallery…"
      error={page.error}
      errorSubject="your image gallery"
      onRetry={page.retry}
      hasMore={page.hasMore}
      remaining={page.total - items.length}
      onLoadMore={page.loadMore}
      emptyText={query || scope || type ? 'No images match your search or filters.' : 'No images in your gallery yet.'}
      onSelect={handleSelectCard}
      selectedKeys={multiple ? picked : null}
      disabledKeys={multiple ? new Set(excluded) : null}
    />
  );
}
