/**
 * AlbumsManager — manage albums (ordered track collections under an artist).
 *
 * Master-detail: a list of albums on the left, an editor on the right. An album
 * carries a title, artist (via ArtistPicker), description, genre, release year,
 * cover art (generate via image-gen, or pick/upload through GalleryImagePicker —
 * same affordances as the artist portrait), and an ordered list of tracks (add
 * from existing tracks, reorder, remove). Mirrors the Authors/Artists
 * master-detail pattern.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import MediaImage from '../MediaImage.jsx';
import { generateImage } from '../../services/apiImageVideo.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from '../../lib/router/index.js';
import { Plus, Loader2, Trash2, Save, ImageIcon, Sparkles, X, ArrowUp, ArrowDown } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import toast from '../ui/Toast';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import Field from '../ui/FormField';
import ListLoadError from '../ui/ListLoadError';
import useMediaJobProgress from '../../hooks/useMediaJobProgress';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useCoalescedRead from '../../hooks/useCoalescedRead';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { formatTimecode } from '../../lib/formatters';
import ArtistPicker from './ArtistPicker';
import AlbumTrackPicker from './AlbumTrackPicker';
import {
  listAlbums,
  createAlbum,
  updateAlbum,
  deleteAlbum,
} from '../../services/apiAlbums.js';
import {
  TITLE_MAX as ALBUM_TITLE_MAX,
  DESCRIPTION_MAX as ALBUM_DESCRIPTION_MAX,
  GENRE_MAX as ALBUM_GENRE_MAX,
  RELEASE_YEAR_MIN as ALBUM_RELEASE_YEAR_MIN,
  RELEASE_YEAR_MAX as ALBUM_RELEASE_YEAR_MAX,
} from '../../../../server/lib/albumLimits.js';
import { listTrackSummaries } from '../../services/apiTracks.js';

// Cap cover uploads so the base64 round-trip stays small. Enforced by
// GalleryImagePicker's `maxBytes`.

const emptyForm = () => ({
  title: '', artistId: '', artist: '', description: '', genre: '', releaseYear: '', coverImageUrl: '', trackIds: [],
});

const formFromAlbum = (a) => ({
  title: a.title || '',
  artistId: a.artistId || '',
  artist: a.artist || '',
  description: a.description || '',
  genre: a.genre || '',
  releaseYear: a.releaseYear != null ? String(a.releaseYear) : '',
  coverImageUrl: a.coverImageUrl || '',
  trackIds: Array.isArray(a.trackIds) ? a.trackIds : [],
});

// Build the cover-art image-gen prompt from the album's title/genre/artist +
// description. Album covers are square, so callers render at 1024×1024.
const buildCoverPrompt = (f) => {
  const bits = [
    'Album cover art.',
    f.title && `Album: "${f.title.trim()}".`,
    f.artist && `Artist: ${f.artist.trim()}.`,
    f.genre && `Genre: ${f.genre.trim()}.`,
    f.description && f.description.trim(),
  ].filter(Boolean);
  return bits.join(' ');
};

export default function AlbumsManager() {
  const navigate = useNavigate();
  // Selection lives in the URL (`/music/albums/:id`, `/music/albums/new`) so it's
  // deep-linkable and reload-safe. `id === 'new'` = create; a real id = edit.
  const { id } = useParams();
  const [albums, setAlbums] = useState([]);
  const [allTracks, setAllTracks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [startingGen, setStartingGen] = useState(false);
  const [genJobId, setGenJobId] = useState(null);
  const [trackPickerOpen, setTrackPickerOpen] = useState(false);
  const genRequestRef = useRef(0);

  const gen = useMediaJobProgress(genJobId);
  const isGenerating = startingGen || !!genJobId;

  const setCover = (url) => setForm((f) => ({ ...f, coverImageUrl: url }));
  const clearGeneration = () => { genRequestRef.current += 1; setGenJobId(null); setStartingGen(false); };

  // Albums and the track pool load together; either failing is an error with
  // Retry, never an empty list (and never a "not found" for the open album).
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    Promise.all([
      listAlbums({ silent: true }),
      listTrackSummaries({ silent: true }),
    ])
      .then(([albumList, trackList]) => {
        if (!active) return;
        setAlbums(Array.isArray(albumList) ? albumList : []);
        setAllTracks(Array.isArray(trackList) ? trackList : []);
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err : new Error('Request failed'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loadAttempt]);

  // An album or track changed elsewhere: refresh both lists in place; the form hydrates once per selection.
  const rereadLists = useCallback(async () => {
    const lists = await Promise.all([listAlbums({ silent: true }), listTrackSummaries({ silent: true })]).catch(() => null);
    // A failed background read keeps the lists already shown.
    if (!lists) return;
    const [albumList, trackList] = lists;
    if (Array.isArray(albumList)) setAlbums(albumList);
    if (Array.isArray(trackList)) setAllTracks(trackList);
  }, []);
  const refreshLists = useCoalescedRead(rereadLists);
  useSocketEvent('album:changed', refreshLists, { reconcile: refreshLists });
  useSocketEvent('track:changed', refreshLists);

  useEffect(() => {
    if (!genJobId) return;
    if (gen.status === 'completed' && gen.filename) {
      setCover(gen.path || `/data/images/${gen.filename}`);
      setGenJobId(null);
      toast.success('Cover generated');
    } else if (gen.status === 'failed' || gen.status === 'canceled') {
      setGenJobId(null);
      toast.error(gen.error || 'Cover generation failed');
    }
  }, [genJobId, gen.status, gen.filename, gen.path, gen.error]);

  const isCreate = id === 'new';
  const selected = useMemo(
    () => (isCreate || !id ? null : albums.find((a) => a.id === id) || null),
    [albums, id, isCreate],
  );
  const notFound = !isCreate && !!id && !loading && !loadError && !selected;
  const tracksById = useMemo(() => new Map(allTracks.map((t) => [t.id, t])), [allTracks]);
  const overLimit = isTextOverLimit(form.description, ALBUM_DESCRIPTION_MAX);
  const canGenerate = !!(form.title.trim() || form.genre.trim() || form.description.trim());

  const selectAlbum = (a) => navigate(`/music/albums/${encodeURIComponent(a.id)}`);
  const startCreate = () => navigate('/music/albums/new');

  // Hydrate the editor form from the URL-selected album. Keyed on the id so a
  // list refresh doesn't clobber the open form; resets run for every selection
  // change (incl. idle / not-found) so a stray render can't land on the previous
  // album (see Authors.jsx for the base pattern).
  const hydratedRef = useRef(null);
  const selectionKey = id ?? null;
  useEffect(() => {
    if (loading || loadError) return;
    if (hydratedRef.current === selectionKey) return;
    hydratedRef.current = selectionKey;
    cancelDelete();
    clearGeneration();
    setTrackPickerOpen(false);
    if (isCreate) setForm(emptyForm());
    else if (selected) setForm(formFromAlbum(selected));
  }, [selectionKey, isCreate, selected, loading, loadError]);

  const handleGenerateCover = async () => {
    if (isGenerating) return;
    if (!canGenerate) { toast.error('Add a title, genre, or description to generate from'); return; }
    const requestId = genRequestRef.current;
    setStartingGen(true);
    const queued = await generateImage({
      prompt: buildCoverPrompt(form),
      width: 1024,
      height: 1024,
    }, { silent: true }).catch((err) => ({ error: err }));
    if (genRequestRef.current !== requestId) return;
    setStartingGen(false);
    if (queued?.error) { toast.error(queued.error.message || 'Cover generation failed'); return; }
    if (queued.jobId) { setGenJobId(queued.jobId); toast.success('Generating cover…'); return; }
    const path = queued.path || (queued.filename ? `/data/images/${queued.filename}` : '');
    if (path) { setCover(path); toast.success('Cover generated'); }
    else toast.error('Cover generation returned no image');
  };

  // Both "pick an existing gallery image" and "upload one from disk" land here —
  // GalleryImagePicker's `allowUpload` owns the read + POST and hands back the
  // saved image already normalized (issue #4127). The album-switch guard that
  // used to live here moved into the picker, which drops an upload that lands
  // after its modal was dismissed.
  const handleCoverPick = (item) => {
    setGalleryOpen(false);
    const url = item?.previewUrl || (item?.filename ? `/data/images/${item.filename}` : '');
    if (url) setCover(url);
  };

  // Ordered track-list editing (display-only order is the trackIds array).
  const addTrack = (trackId) => setForm((f) => (f.trackIds.includes(trackId) ? f : { ...f, trackIds: [...f.trackIds, trackId] }));
  const removeTrack = (trackId) => setForm((f) => ({ ...f, trackIds: f.trackIds.filter((id) => id !== trackId) }));
  const moveTrack = (idx, dir) => setForm((f) => {
    const next = [...f.trackIds];
    const j = idx + dir;
    if (j < 0 || j >= next.length) return f;
    [next[idx], next[j]] = [next[j], next[idx]];
    return { ...f, trackIds: next };
  });

  // `includeTrackIds` gates the membership field: on an UPDATE we send `trackIds`
  // only when the user actually reordered/added/removed tracks vs the loaded
  // record — otherwise a metadata-only save on a stale form would re-send an old
  // list and the server's reconcile would clobber a track another tab/API added.
  const buildPayload = ({ includeTrackIds }) => {
    const yearNum = form.releaseYear.trim() === '' ? null : Number(form.releaseYear);
    const payload = {
      title: form.title.trim(),
      artistId: form.artistId,
      artist: form.artist,
      description: form.description,
      genre: form.genre,
      releaseYear: Number.isFinite(yearNum) ? yearNum : null,
      coverImageUrl: form.coverImageUrl,
    };
    if (includeTrackIds) payload.trackIds = form.trackIds;
    return payload;
  };

  const handleSave = async () => {
    const title = form.title.trim();
    if (!title) { toast.error('Album title is required'); return; }
    setSaving(true);
    if (isCreate) {
      const created = await createAlbum(buildPayload({ includeTrackIds: true }), { silent: true }).catch((err) => { toast.error(err.message || 'Failed to create album'); return null; });
      setSaving(false);
      if (!created) return;
      setAlbums((prev) => [...prev, created].sort((a, b) => (a.title || '').localeCompare(b.title || '')));
      navigate(`/music/albums/${encodeURIComponent(created.id)}`);
      toast.success(`Created "${created.title}"`);
    } else {
      // Did the track list actually change vs the loaded record?
      const original = selected?.trackIds || [];
      const trackIdsChanged = original.length !== form.trackIds.length
        || original.some((id, i) => id !== form.trackIds[i]);
      const updated = await updateAlbum(id, buildPayload({ includeTrackIds: trackIdsChanged }), { silent: true }).catch((err) => { toast.error(err.message || 'Failed to save album'); return null; });
      setSaving(false);
      if (!updated) return;
      setAlbums((prev) => prev.map((a) => (a.id === updated.id ? updated : a)).sort((a, b) => (a.title || '').localeCompare(b.title || '')));
      toast.success('Saved');
    }
  };

  const handleDelete = async () => {
    if (!selected) return;
    const prior = albums;
    setAlbums((prev) => prev.filter((a) => a.id !== selected.id));
    navigate('/music/albums');
    await deleteAlbum(selected.id, { silent: true }).catch((err) => { toast.error(err.message || 'Delete failed'); setAlbums(prior); });
  };

  const availableTracks = allTracks.filter((t) => !form.trackIds.includes(t.id));
  const addTracks = (tracks) => tracks.forEach((track) => addTrack(track.id));

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <p className="text-sm text-gray-400 max-w-2xl">
          Albums group ordered tracks under an artist, with cover art. Generate a cover from the title +
          genre, or choose/upload one from your gallery. Add tracks from the Tracks tab and order them here.
        </p>
        <button
          type="button"
          onClick={startCreate}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-accent hover:bg-port-accent/90 text-white text-sm font-medium shrink-0"
        >
          <Plus size={16} aria-hidden="true" /> New Album
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[260px_1fr] gap-4">
        <div className="bg-port-card border border-port-border rounded-lg p-2">
          {loading ? (
            <div className="text-sm p-2"><BrailleSpinner text="Loading…" /></div>
          ) : loadError ? (
            <ListLoadError what="albums" error={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} />
          ) : albums.length === 0 ? (
            <div className="text-gray-500 text-sm p-2">
              No albums yet.{' '}
              <button type="button" onClick={startCreate} className="text-port-accent hover:underline">New Album</button>
            </div>
          ) : (
            <ul className="space-y-1">
              {albums.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => selectAlbum(a)}
                    className={`w-full text-left px-2 py-2 rounded text-sm flex items-center gap-2 ${
                      a.id === id ? 'bg-port-accent/20 text-white' : 'text-gray-300 hover:bg-port-bg'
                    }`}
                  >
                    {a.coverImageUrl ? (
                      <MediaImage thumbnail src={a.coverImageUrl} alt="" className="w-8 h-8 rounded object-cover border border-port-border shrink-0" />
                    ) : (
                      <span className="w-8 h-8 rounded border border-port-border bg-port-bg flex items-center justify-center text-gray-600 shrink-0"><ImageIcon size={14} /></span>
                    )}
                    <span className="flex-1 min-w-0">
                      <span className="block truncate">{a.title}</span>
                      <span className="block text-[11px] text-gray-500 truncate">{(a.trackIds?.length || 0)} track{(a.trackIds?.length || 0) === 1 ? '' : 's'}{a.genre ? ` · ${a.genre}` : ''}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="bg-port-card border border-port-border rounded-lg p-4">
          {notFound ? (
            <div className="text-gray-500 text-sm">
              That album could not be found — it may have been deleted.{' '}
              <button type="button" onClick={() => navigate('/music/albums')} className="text-port-accent hover:underline">
                Back to albums
              </button>
            </div>
          ) : !isCreate && !selected ? (
            <div className="text-gray-500 text-sm">
              <p>Select an album to edit, or create a new one.</p>
              <button type="button" onClick={startCreate} className="mt-3 inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-accent hover:bg-port-accent/90 text-white text-sm font-medium">
                <Plus size={16} aria-hidden="true" /> New Album
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex gap-4 items-start">
                {/* Cover art */}
                <div className="shrink-0">
                  {isGenerating ? (
                    <div className="relative w-28 h-28 rounded border border-port-border bg-port-bg overflow-hidden flex items-center justify-center">
                      {gen.currentImage ? (
                        <img src={`data:image/png;base64,${gen.currentImage}`} alt="Generating cover preview" className="w-full h-full object-cover opacity-70" />
                      ) : <Loader2 size={22} className="animate-spin text-port-accent" />}
                      {gen.totalSteps ? (
                        <div className="absolute bottom-0 inset-x-0 port-media-overlay text-[9px] text-center py-0.5 font-mono">{Math.round((gen.step / gen.totalSteps) * 100)}%</div>
                      ) : null}
                    </div>
                  ) : form.coverImageUrl ? (
                    <div className="relative">
                      <img src={form.coverImageUrl} alt="Album cover" className="w-28 h-28 rounded object-cover border border-port-border bg-port-bg" />
                      <button type="button" onClick={() => setCover('')} title="Remove cover" aria-label="Remove cover" className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute -top-2 -right-2 p-1 rounded-full bg-port-bg border border-port-border text-gray-400 hover:text-port-error">
                        <X size={12} />
                      </button>
                    </div>
                  ) : (
                    <div className="w-28 h-28 rounded border border-dashed border-port-border bg-port-bg flex items-center justify-center text-gray-600"><ImageIcon size={24} /></div>
                  )}
                </div>
                <div className="flex-1 space-y-2">
                  <Field compact label="Title">
                    <input value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} placeholder="Album title" maxLength={ALBUM_TITLE_MAX} className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white" autoFocus />
                  </Field>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button type="button" onClick={handleGenerateCover} disabled={isGenerating || !canGenerate || overLimit} title={canGenerate ? 'Generate a cover' : 'Add a title, genre, or description first'} className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-white text-sm hover:border-port-accent disabled:opacity-50">
                      {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} Generate cover
                    </button>
                    <button type="button" onClick={() => setGalleryOpen(true)} disabled={isGenerating} title="Pick a gallery image, or upload one from this device" className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-white text-sm hover:border-port-accent disabled:opacity-50">
                      <ImageIcon size={14} /> Choose or upload
                    </button>
                  </div>
                </div>
              </div>

              <Field compact label="Artist">
                <ArtistPicker id="album-artist" value={form.artistId} name={form.artist} onChange={(artistId, artist) => setForm((f) => ({ ...f, artistId, artist }))} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field compact label="Genre">
                  <input value={form.genre} onChange={(e) => setForm((f) => ({ ...f, genre: e.target.value }))} placeholder="dream pop" maxLength={ALBUM_GENRE_MAX} className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm" />
                </Field>
                <Field compact label="Release year">
                  <input type="number" value={form.releaseYear} onChange={(e) => setForm((f) => ({ ...f, releaseYear: e.target.value }))} placeholder="2026" min={ALBUM_RELEASE_YEAR_MIN} max={ALBUM_RELEASE_YEAR_MAX} className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm" />
                </Field>
              </div>
              <Field compact label="Description" hint="Liner notes / blurb.">
                <LimitedTextarea value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} rows={3} limit={ALBUM_DESCRIPTION_MAX} className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm" />
              </Field>

              <Field compact label="Tracks" hint="Ordered — reorder with the arrows. Add from your existing tracks.">
                {form.trackIds.length === 0 ? (
                  <p className="text-xs text-gray-500">No tracks on this album yet.</p>
                ) : (
                  <ol className="space-y-1">
                    {form.trackIds.map((tid, idx) => {
                      const t = tracksById.get(tid);
                      return (
                        <li key={tid} className="flex items-center gap-2 px-2 py-1.5 rounded bg-port-bg border border-port-border">
                          <span className="text-[11px] text-gray-500 w-5 text-right">{idx + 1}.</span>
                          <span className="flex-1 min-w-0 truncate text-sm text-gray-200">{t ? t.title : <span className="text-gray-500 italic">(missing track)</span>}</span>
                          {t?.durationSec ? <span className="text-[11px] text-gray-500">{formatTimecode(t.durationSec)}</span> : null}
                          <button type="button" onClick={() => moveTrack(idx, -1)} disabled={idx === 0} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-white disabled:opacity-30" aria-label="Move up"><ArrowUp size={13} /></button>
                          <button type="button" onClick={() => moveTrack(idx, 1)} disabled={idx === form.trackIds.length - 1} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-white disabled:opacity-30" aria-label="Move down"><ArrowDown size={13} /></button>
                          <button type="button" onClick={() => removeTrack(tid)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error" aria-label="Remove track"><X size={13} /></button>
                        </li>
                      );
                    })}
                  </ol>
                )}
                {availableTracks.length > 0 ? (
                  <button type="button" onClick={() => setTrackPickerOpen(true)} className="mt-2 inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-bg border border-port-border text-white text-sm hover:border-port-accent">
                    <Plus size={14} aria-hidden="true" /> Add tracks
                  </button>
                ) : (
                  <p className="text-[11px] text-gray-500 mt-2">All your tracks are on this album. Create more in the Tracks tab.</p>
                )}
              </Field>

              <div className="flex items-center gap-2 pt-1 flex-wrap">
                <button type="button" onClick={handleSave} disabled={saving || !form.title.trim() || overLimit} className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-accent text-white text-sm font-medium disabled:opacity-50">
                  {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  {isCreate ? 'Create' : 'Save'}
                </button>
                {!isCreate && selected ? (
                  isConfirmingDelete(selected.id) ? (
                    <ConfirmButtonPair
                      prompt="Delete this album?"
                      confirmText="Yes, delete"
                      ariaLabel="Confirm delete album"
                      tone="error"
                      onConfirm={() => confirmDelete(handleDelete)}
                      onCancel={cancelDelete}
                    />
                  ) : (
                    <button type="button" onClick={() => requestDelete(selected.id)} className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-gray-400 hover:text-port-error text-sm">
                      <Trash2 size={14} /> Delete
                    </button>
                  )
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>

      <GalleryImagePicker open={galleryOpen} onClose={() => setGalleryOpen(false)} onSelect={handleCoverPick} allowUpload />
      <AlbumTrackPicker open={trackPickerOpen} tracks={availableTracks} onClose={() => setTrackPickerOpen(false)} onAdd={addTracks} />
    </div>
  );
}
