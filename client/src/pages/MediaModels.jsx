import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { Link } from '../lib/router/index.js';
/**
 * Media Models — manage the model catalog + clean up cached weights.
 *
 * Three concerns share this page:
 *  1. Model catalog (registry): the image/video base models that can be picked
 *     in the gen forms. Built-in entries are read-only; user-added entries
 *     (installed from Hugging Face) are editable/removable. Adding a model here
 *     appends a `data/media-models.json` entry and hot-reloads the registry —
 *     no server restart (issue #2124).
 *  2. MiniMax H3 text encoders: selectable prompt conditioners are separately
 *     downloadable, so they need the same install/delete lifecycle as models.
 *  3. Cached weights: HF models live at Hugging Face's configured cache
 *     location. PortOS doesn't move or symlink them — it reads sizes for
 *     display and offers Delete to free disk.
 *     LoRAs sit in `data/loras/`.
 *
 * The two views are JOINED on the HF repo id: a catalog row whose weights are
 * on disk shows its size and a "Delete weights" action inline, so freeing disk
 * for a model no longer means scrolling to a second list to find the same model
 * again. The cached-weights section below only lists orphaned/removed repos.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { AlertTriangle, Trash2, Image as ImageIcon, Film, Plus, Pencil, Lock, X, Check, HardDrive } from '../components/icons';
import toast from '../components/ui/Toast';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import Drawer from '../components/Drawer.jsx';
import Banner from '../components/ui/Banner.jsx';
import FormAlert from '../components/ui/FormAlert';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import BrailleSpinner from '../components/BrailleSpinner.jsx';
import useConfirmDelete from '../hooks/useConfirmDelete';
import { useModelDownloadStatus, textEncoderDownloadId } from '../hooks/useModelDownloadStatus';
import ModelDownloadBadge from '../components/media/ModelDownloadBadge';
import ModelScanBadge from '../components/models/ModelScanBadge.jsx';
import { ModelScanProvider } from '../components/models/ModelScanContext.jsx';
import { formatBytes } from '../lib/formatters.js';
import {
  setMediaModelEnabled,
  requestMediaModelSupport,
  listCachedModels,
  deleteCachedModel,
  deleteLora,
  listMediaModelRegistry,
  addMediaModelFromHf,
  patchCustomMediaModel,
  removeCustomMediaModel,
} from '../services/apiImageVideo.js';

const REQUEST_LIMIT = 4000;

const DISK_USAGE_LABELS = { models: 'Hugging Face cache', loras: 'LoRAs', images: 'Generated images', videos: 'Generated videos' };
const EMPTY_REGISTRY = { video: [], image: [], textEncoders: [] };

/** Disk use per folder and in total. A folder nobody could measure is named, never counted as 0. */
function DiskUsage({ data }) {
  const usage = data?.diskUsage || {};
  const known = Object.values(usage).filter(Number.isFinite);
  const unsized = (data?.models || []).some((model) => model.size === null);
  const partial = unsized || known.length < Object.keys(DISK_USAGE_LABELS).length;
  const figure = (bytes, atLeast) => {
    if (!data) return 'Measuring…';
    return Number.isFinite(bytes) ? `${atLeast ? 'at least ' : ''}${formatBytes(bytes)}` : 'Not measured';
  };
  return (
    <dl className="grid grid-cols-2 md:grid-cols-5 gap-2">
      {[...Object.entries(DISK_USAGE_LABELS), ['total', 'Total']].map(([key, label]) => (
        <div key={key} className="bg-port-card border border-port-border rounded-xl p-2 sm:p-4">
          <dt className="text-xs text-port-text-muted">{label}</dt>
          <dd className="text-lg font-semibold text-port-text">
            {key === 'total'
              ? figure(known.length ? known.reduce((sum, bytes) => sum + bytes, 0) : null, partial)
              : figure(usage[key], key === 'models' && unsized)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// A delete frees space in one folder, so its figure and the total go down with it.
const withoutBytes = (usage, key, bytes) => (Number.isFinite(usage?.[key]) && Number.isFinite(bytes)
  ? { ...usage, [key]: Math.max(0, usage[key] - bytes) }
  : usage);

const DESTRUCTIVE_BTN = 'px-3 py-1.5 pointer-coarse:min-h-11 text-xs bg-port-error/20 hover:bg-port-error/40 text-port-error rounded disabled:opacity-50 flex items-center gap-1';

/**
 * One arm-then-confirm destructive action. Every delete on this page —
 * a catalog row's weights, a text encoder, a catalog row's registry entry, an
 * orphaned cache dir, or a LoRA — are the same shape: a trigger that arms
 * `confirmKey`, swapped in place for the inline confirm pair. Keeping it in
 * one component means the confirm UX can't drift between them. `confirm` is a
 * useConfirmDelete() result, so only one action across the whole page is ever
 * armed.
 */
function DeleteAction({
  confirm,
  confirmKey,
  prompt,
  ariaLabel,
  label,
  itemName,
  confirmText = 'Delete',
  busyText = 'Deleting…',
  busy = false,
  disabled = false,
  title,
  className = DESTRUCTIVE_BTN,
  icon: Icon = Trash2,
  onConfirm,
}) {
  if (confirm.isConfirming(confirmKey)) {
    return (
      <ConfirmButtonPair
        prompt={prompt}
        confirmText={confirmText}
        confirmIcon={Icon}
        busyText={busyText}
        busy={busy}
        ariaLabel={ariaLabel}
        onConfirm={() => confirm.confirmDelete(onConfirm)}
        onCancel={confirm.cancelDelete}
        className="shrink-0"
      />
    );
  }
  return (
    <button
      type="button"
      onClick={() => confirm.requestDelete(confirmKey)}
      disabled={busy || disabled}
      title={title}
      aria-label={itemName ? `${busy ? busyText : label} ${itemName}` : undefined}
      className={className}
    >
      <Icon className="w-3 h-3" /> {busy ? busyText : label}
    </button>
  );
}

export default function MediaModels() {
  // Null until the disk has been read, which can take a minute. Nothing on the page may call that "none".
  const [data, setData] = useState(null);
  const [registry, setRegistry] = useState(EMPTY_REGISTRY);
  const [registryState, setRegistryState] = useState({ loading: true, error: null });
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  // Add-from-HF form state
  const [catalogFilter, setCatalogFilter] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const repoInput = useRef(null);
  useEffect(() => {
    if (addOpen) repoInput.current?.focus();
  }, [addOpen]);
  const [hfUrl, setHfUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [supportKind, setSupportKind] = useState('image');
  const [supportRequest, setSupportRequest] = useState('');
  const [requestingSupport, setRequestingSupport] = useState(false);
  const [supportTask, setSupportTask] = useState(null);
  const [addError, setAddError] = useState(null);

  // Inline edit state for a user-added entry
  const [editId, setEditId] = useState(null);
  const [editFields, setEditFields] = useState({ name: '', steps: '', guidance: '' });

  // One armed destructive action at a time, page-wide. Keys are namespaced
  // (`weights:` / `entry:` on a catalog row, `cache:` / `lora:` below) because
  // a catalog row carries TWO different deletes — its weights and its entry.
  const deleteConfirm = useConfirmDelete();
  // H3 conditioner downloads already use the video download lane (including
  // its SSE progress and cache verification). Reuse it here so installing from
  // Models has the exact same explicit, recoverable behavior as Video Gen.
  const textEncoderDownloads = useModelDownloadStatus({ kind: 'video' });
  const wasDownloadingTextEncoder = useRef(false);

  const loadRegistry = useCallback(() => {
    setRegistryState((previous) => ({ ...previous, loading: true }));
    listMediaModelRegistry({ silent: true }).then(
      (value) => { setRegistry(value); setRegistryState({ loading: false, error: null }); },
      (err) => setRegistryState({ loading: false, error: err }),
    );
  }, []);

  const refresh = useCallback(() => {
    setError(null);
    // silent:true — the failure renders as the page's own full error state;
    // the default toast would duplicate it. Mirrors handleAddFromHf, whose
    // setAddError path is already silent.
    listCachedModels({ silent: true })
      .then(setData)
      .catch(err => setError(err?.message || 'Failed to load media models'));
    loadRegistry();
  }, [loadRegistry]);

  useEffect(() => { refresh(); }, [refresh]);

  // The shared download hook refreshes its own cache badge when an SSE pull
  // closes. Refresh the manager's cache-directory list once too, so the new
  // encoder immediately gains its Delete weights action without a page reload.
  useEffect(() => {
    if (textEncoderDownloads.downloading) {
      wasDownloadingTextEncoder.current = true;
      return undefined;
    }
    if (!wasDownloadingTextEncoder.current) return undefined;
    wasDownloadingTextEncoder.current = false;
    let active = true;
    listCachedModels({ silent: true }).then((d) => { if (active) setData(d); }).catch(() => {});
    return () => { active = false; };
  }, [textEncoderDownloads.downloading]);

  const dropCachedModel = (id, freedSharedBytes = 0) => setData((d) => {
    const model = d.models.find((m) => m.id === id);
    const ownBytes = Number.isFinite(model?.size) ? model.size - (model.sharedBytes || 0) : null;
    return {
      ...d,
      models: d.models.filter((m) => m.id !== id),
      diskUsage: withoutBytes(d.diskUsage, 'models', ownBytes == null ? null : ownBytes + freedSharedBytes),
    };
  });

  const handleDeleteModel = async (id) => {
    setBusy(id);
    await deleteCachedModel(id, { silent: true })
      .then((result) => {
        toast.success('Model deleted — will re-download on next use');
        dropCachedModel(id, result?.freedSharedBytes);
      })
      .catch((err) => toast.error(err.message || 'Couldn’t delete cached model'))
      .finally(() => setBusy(null));
  };

  const handleDeleteLora = async (filename) => {
    setBusy(filename);
    await deleteLora(filename, { silent: true })
      .then(() => {
        toast.success('LoRA deleted');
        setData((d) => ({
          ...d,
          loras: d.loras.filter((l) => l.filename !== filename),
          diskUsage: withoutBytes(d.diskUsage, 'loras', d.loras.find((l) => l.filename === filename)?.size),
        }));
      })
      .catch((err) => toast.error(err.message || 'Couldn’t delete LoRA'))
      .finally(() => setBusy(null));
  };

  const handleDeleteTextEncoder = async (encoder, cacheId) => {
    setBusy(cacheId);
    await deleteCachedModel(cacheId, { silent: true })
      .then(async (result) => {
        toast.success(`${encoder.label} deleted — re-download it before selecting it in Video Gen`);
        dropCachedModel(cacheId, result?.freedSharedBytes);
        await textEncoderDownloads.refresh();
      })
      .catch((err) => toast.error(err.message || `Couldn’t delete ${encoder.label}`))
      .finally(() => setBusy(null));
  };

  const handleAddFromHf = async (e) => {
    e?.preventDefault?.();
    const url = hfUrl.trim();
    if (!url || adding) return;
    setAdding(true);
    setAddError(null);
    await addMediaModelFromHf({ url, silent: true })
      .then((result) => {
        toast.success(`Added ${result?.entry?.name || 'model'} — download its weights from the gen form`);
        setHfUrl('');
        setCatalogFilter('');
        setAddOpen(false);
        // The response carries the server-derived entry + kind, so update the
        // registry list locally instead of refetching (both round-trips).
        const kind = result?.kind === 'image' ? 'image' : 'video';
        const entry = { ...result.entry, kind, builtIn: false };
        setRegistry((r) => ({ ...r, [kind]: [...r[kind], entry] }));
      })
      .catch((err) => setAddError(err?.message || 'Failed to add model'))
      .finally(() => setAdding(false));
  };

  const toggleEnabled = async (model) => {
    setBusy(model.id);
    await setMediaModelEnabled(model.id, model.enabled === false, { silent: true })
      .then(updated => {
        const merge = list => list.map(m => m.id === model.id ? { ...m, enabled: updated.enabled } : m);
        setRegistry(r => ({ ...r, video: merge(r.video), image: merge(r.image) }));
      })
      .catch(err => toast.error(err.message || 'Could not update model availability'))
      .finally(() => setBusy(null));
  };

  const requestSupport = async (event) => {
    event.preventDefault();
    setRequestingSupport(true);
    setSupportTask(null);
    await requestMediaModelSupport({ kind: supportKind, request: supportRequest.trim() }, { silent: true })
      .then(task => { setSupportTask(task); setSupportRequest(''); })
      .catch(err => toast.error(err.message || 'Could not queue support request'))
      .finally(() => setRequestingSupport(false));
  };

  const startEdit = (m) => {
    setEditId(m.id);
    setEditFields({
      name: m.name ?? '',
      steps: m.steps ?? '',
      guidance: m.guidance ?? '',
    });
  };

  const cancelEdit = () => { setEditId(null); };

  const saveEdit = async (id) => {
    // Only send numeric fields the user actually filled in. A CLEARED input
    // must be OMITTED (not coerced): `Number('')` is 0 — a finite value that
    // trips the server's min(1) validator with a confusing 400 — so guard on
    // the raw string being non-blank BEFORE coercing, then also drop NaN from
    // non-numeric text. Omitted fields keep their prior value (PATCH is a
    // partial merge server-side).
    const parseField = (raw) => {
      if (typeof raw !== 'string' || raw.trim() === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const steps = parseField(editFields.steps);
    const guidance = parseField(editFields.guidance);
    const patch = { name: editFields.name.trim() };
    if (steps !== undefined) patch.steps = steps;
    if (guidance !== undefined) patch.guidance = guidance;
    setBusy(id);
    await patchCustomMediaModel(id, patch, { silent: true })
      .then((updated) => {
        toast.success('Model updated');
        setEditId(null);
        // Merge the returned fields into the matching registry row locally
        // instead of refetching the whole catalog + cache.
        const merge = (list) => list.map((m) => (m.id === id ? { ...m, ...updated } : m));
        setRegistry((r) => ({ ...r, video: merge(r.video), image: merge(r.image) }));
      })
      .catch((err) => toast.error(err.message || 'Couldn’t update custom model'))
      .finally(() => setBusy(null));
  };

  const handleRemoveCustom = async (id) => {
    setBusy(id);
    await removeCustomMediaModel(id, { silent: true })
      .then(() => {
        toast.success('Custom model removed');
        setRegistry((r) => ({
          ...r,
          video: r.video.filter((m) => m.id !== id),
          image: r.image.filter((m) => m.id !== id),
        }));
      })
      .catch((err) => toast.error(err.message || 'Couldn’t remove custom model'))
      .finally(() => setBusy(null));
  };

  if (error) {
    return (
      <div className="p-6 text-center">
        <AlertTriangle size={32} className="mx-auto text-port-warning mb-3" />
        <p className="text-port-text-muted mb-3">Couldn't load media models: {error}</p>
        <button type="button" onClick={refresh} className="px-4 py-2 bg-port-card border border-port-border rounded-lg text-port-text hover:bg-port-bg">
          Retry
        </button>
      </div>
    );
  }

  // repo -> cached HF dir entry. Both sides key off `org/name`, so a catalog
  // row can report its own on-disk size and delete its own weights.
  const hubRead = data != null && data.diskUsage?.models !== null;
  const cachedByRepo = new Map((data?.models || []).filter((m) => m.repo).map((m) => [m.repo, m]));
  // Older servers only returned video/image from this endpoint. Treat an
  // absent textEncoders field as an empty catalog rather than letting a mixed
  // version federation/UI update turn the page into a blank error state.
  const textEncoders = Array.isArray(registry.textEncoders) ? registry.textEncoders : [];
  const claimedRepos = new Set(
    [...registry.video, ...registry.image, ...textEncoders].map((m) => m.repo).filter(Boolean),
  );
  // Anything the catalog doesn't cover: repos whose catalog entry was removed
  // but whose (multi-GB) weights are still on disk. Text encoders now have
  // their own first-class rows below rather than hiding in this catch-all list.
  const unclaimedCached = (data?.models || []).filter((m) => !claimedRepos.has(m.repo));

  const query = catalogFilter.trim().toLowerCase();
  const matchesFilter = model => [model.name, model.repo].some(value => value?.toLowerCase().includes(query));
  const videos = query ? registry.video.filter(matchesFilter) : registry.video;
  const images = query ? registry.image.filter(matchesFilter) : registry.image;
  const catalogReady = !registryState.loading && !registryState.error;
  const hasEntries = registry.video.length > 0 || registry.image.length > 0;

  const renderRegistryRow = (m) => {
    const isEditing = editId === m.id;
    const cached = m.repo ? cachedByRepo.get(m.repo) : null;
    const weightsBusy = cached && busy === cached.id;
    // Same key the row is rendered under: an id can repeat across kinds, and a
    // bare id would arm the image and video rows together.
    const rowKey = `${m.kind}-${m.id}`;
    return (
      <div key={rowKey} className="bg-port-bg border border-port-border rounded-lg p-3">
        {isEditing ? (
          <div className="space-y-2">
            <div>
              <label htmlFor={`edit-name-${m.id}`} className="block text-xs text-port-text-muted mb-1">Name</label>
              <input
                id={`edit-name-${m.id}`}
                type="text"
                value={editFields.name}
                onChange={(e) => setEditFields((f) => ({ ...f, name: e.target.value }))}
                className="w-full px-2 py-1 text-sm bg-port-card border border-port-border rounded text-port-text pointer-coarse:min-h-11"
              />
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label htmlFor={`edit-steps-${m.id}`} className="block text-xs text-port-text-muted mb-1">Steps</label>
                <input
                  id={`edit-steps-${m.id}`}
                  type="number"
                  min="1"
                  max="200"
                  value={editFields.steps}
                  onChange={(e) => setEditFields((f) => ({ ...f, steps: e.target.value }))}
                  className="w-full px-2 py-1 text-sm bg-port-card border border-port-border rounded text-port-text pointer-coarse:min-h-11"
                />
              </div>
              <div className="flex-1">
                <label htmlFor={`edit-guidance-${m.id}`} className="block text-xs text-port-text-muted mb-1">Guidance</label>
                <input
                  id={`edit-guidance-${m.id}`}
                  type="number"
                  min="0"
                  max="30"
                  step="0.5"
                  value={editFields.guidance}
                  onChange={(e) => setEditFields((f) => ({ ...f, guidance: e.target.value }))}
                  className="w-full px-2 py-1 text-sm bg-port-card border border-port-border rounded text-port-text pointer-coarse:min-h-11"
                />
              </div>
            </div>
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={cancelEdit} disabled={busy === m.id} className="px-3 py-1.5 pointer-coarse:min-h-11 text-xs bg-port-card border border-port-border rounded text-port-text hover:bg-port-bg flex items-center gap-1">
                <X className="w-3 h-3" /> Cancel
              </button>
              <button type="button" onClick={() => saveEdit(m.id)} disabled={busy === m.id} className="port-btn port-btn-tint px-3 py-1.5 pointer-coarse:min-h-11 text-xs rounded disabled:opacity-50 flex items-center gap-1">
                <Check className="w-3 h-3" /> {busy === m.id ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex-1 min-w-0 basis-[min(100%,18rem)]">
              <div className="text-sm text-port-text flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 break-words">{m.name}</span>
                {m.builtIn && <Lock className="w-3 h-3 text-port-text-muted shrink-0" title="Built-in catalog entry (name/steps are read-only)" />}
                {m.deprecated && <span className="text-[10px] px-1 rounded bg-port-warning/20 text-port-warning">legacy</span>}
                {cached && (
                  <span className="text-[10px] px-1 rounded bg-port-success/20 text-port-success shrink-0 flex items-center gap-1">
                    <HardDrive className="w-2.5 h-2.5" /> {cached.sizeHuman}
                  </span>
                )}
              </div>
              <div className="text-xs text-port-text-muted truncate">
                {m.repo || m.id}
                {' · '}
                {m.runtime || m.runner || m.kind}
                {m.steps != null && ` · ${m.steps} steps`}
                {!cached && hubRead && ' · weights not downloaded'}
              </div>
              {/* Added from Hugging Face by the user: scanned on add, rescannable here. */}
              {!m.builtIn && m.repo && (
                <div className="mt-1 flex">
                  <ModelScanBadge target={{ repo: m.repo }} />
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-1 shrink-0">
              <button type="button" disabled={busy !== null} onClick={() => toggleEnabled(m)} aria-label={`${m.enabled === false ? 'Disabled — enable' : 'Enabled — disable'} ${m.name}`} className={`px-2 py-1.5 pointer-coarse:min-h-11 text-xs border rounded disabled:opacity-50 ${m.enabled === false ? 'bg-port-warning/15 text-port-warning border-port-warning/40' : 'bg-port-success/15 text-port-success border-port-success/40'}`}>
                {m.enabled === false ? 'Disabled — enable' : 'Enabled — disable'}
              </button>
              {!m.builtIn && (
                <button type="button" onClick={() => startEdit(m)} aria-label={`Edit ${m.name}`} disabled={busy === m.id} className="px-2 py-1.5 pointer-coarse:min-h-11 text-xs bg-port-card border border-port-border rounded text-port-text hover:bg-port-bg disabled:opacity-50 flex items-center gap-1">
                  <Pencil className="w-3 h-3" /> Edit
                </button>
              )}
              {/* Weights are deletable for BUILT-INS too — the lock only
                  covers the catalog entry, not the multi-GB download. */}
              {cached && (
                <DeleteAction
                  confirm={deleteConfirm}
                  confirmKey={`weights:${rowKey}`}
                  prompt={`Delete ${cached.sizeHuman} of weights?`}
                  ariaLabel={`Confirm deleting cached weights for ${m.name}`}
                  itemName={m.name}
                  label="Delete weights"
                  title="Delete the downloaded weights (re-downloads on next use)"
                  busy={weightsBusy}
                  onConfirm={() => handleDeleteModel(cached.id)}
                />
              )}
              {!m.builtIn && (
                <DeleteAction
                  confirm={deleteConfirm}
                  confirmKey={`entry:${rowKey}`}
                  prompt="Remove from catalog?"
                  ariaLabel={`Confirm removing ${m.name} from the catalog`}
                  itemName={m.name}
                  label="Remove"
                  confirmText="Remove"
                  busyText="Removing…"
                  title="Remove this entry from the model catalog"
                  icon={X}
                  className="px-2 py-1.5 pointer-coarse:min-h-11 text-xs bg-port-card border border-port-border rounded text-port-text hover:bg-port-bg disabled:opacity-50 flex items-center gap-1"
                  busy={busy === m.id}
                  onConfirm={() => handleRemoveCustom(m.id)}
                />
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderTextEncoderRow = (encoder) => {
    const cached = encoder.repo ? cachedByRepo.get(encoder.repo) : null;
    const downloadId = encoder.builtIn ? null : textEncoderDownloadId(encoder.id);
    const status = downloadId ? textEncoderDownloads.getStatus(downloadId) : null;
    const downloading = textEncoderDownloads.activeModelId === downloadId;
    const estimateLabel = encoder.sizeBytes ? `~${formatBytes(encoder.sizeBytes)}` : undefined;
    return (
      <div key={encoder.id} className="bg-port-bg border border-port-border rounded-lg p-3">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="flex-1 min-w-0 basis-[min(100%,18rem)]">
            <div className="text-sm text-port-text flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words">{encoder.label}</span>
              {encoder.builtIn && <Lock className="w-3 h-3 text-port-text-muted shrink-0" title="Included with the MiniMax H3 model weights" />}
              {cached && (
                <span className="text-[10px] px-1 rounded bg-port-success/20 text-port-success shrink-0 flex items-center gap-1">
                  <HardDrive className="w-2.5 h-2.5" /> {cached.sizeHuman}
                </span>
              )}
            </div>
            {encoder.description && <p className="mt-1 text-xs text-port-text-muted">{encoder.description}</p>}
            <p className="mt-1 text-[11px] text-port-text-muted truncate">
              {encoder.builtIn
                ? 'Included with MiniMax H3 model weights'
                : `${encoder.repo} · available for ${encoder.modelIds.length === 1 ? 'MiniMax H3' : `${encoder.modelIds.length} video models`}`}
            </p>
          </div>
          {!encoder.builtIn && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <ModelDownloadBadge
                status={status}
                onDownload={() => textEncoderDownloads.start(downloadId)}
                onCancel={textEncoderDownloads.cancel}
                itemName={encoder.label}
                estimateLabel={estimateLabel}
              />
              {cached && (
                <DeleteAction
                  confirm={deleteConfirm}
                  confirmKey={`text-encoder:${encoder.id}`}
                  prompt={`Delete ${cached.sizeHuman} of ${encoder.label} weights?`}
                  ariaLabel={`Confirm deleting cached weights for ${encoder.label}`}
                  itemName={encoder.label}
                  label="Delete weights"
                  title="Delete this text encoder's downloaded weights (re-download before using it again)"
                  busy={busy === cached.id}
                  disabled={downloading}
                  onConfirm={() => handleDeleteTextEncoder(encoder, cached.id)}
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <ModelScanProvider>
    <div className="space-y-6">
      <DiskUsage data={data} />
      {data && !hubRead && (
        <Banner tone="warning" icon={AlertTriangle}>
          PortOS could not read the Hugging Face cache, so this page cannot tell which weights are downloaded. If the folder is on an external drive, connect the drive and reload the page.
        </Banner>
      )}
      <p className="text-xs text-port-text-muted">
        This page manages image and video models and the Hugging Face cache. <Link to="/models/status" className="text-port-accent underline">Status</Link> lists every downloaded model, whatever runs it.
      </p>

      <div className="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 id="media-catalog" tabIndex={-1} className="text-sm font-medium text-port-text flex items-center gap-2">
            <ImageIcon className="w-4 h-4" /> Model catalog
          </h2>
          <button type="button" aria-haspopup="dialog" onClick={event => { event.currentTarget.focus(); setAddOpen(true); }} className="port-btn port-btn-primary min-h-11">
            <Plus className="w-4 h-4" /> Add Model
          </button>
        </div>
        <nav aria-label="Media model sections" className="flex flex-wrap gap-x-3">
          {[['media-catalog', 'Catalog'], ['media-encoders', 'Encoders'], ['media-cache', 'Other cached weights'], ['media-loras', 'LoRAs']].map(([id, label]) => (
            <a key={id} href={`#${id}`} className="inline-flex items-center min-h-11 min-w-11 text-sm text-port-accent underline">{label}</a>
          ))}
        </nav>
        <label htmlFor="media-catalog-filter" className="block text-xs text-port-text-muted">
          Filter by name or repository
          <input id="media-catalog-filter" type="search" value={catalogFilter} onChange={e => setCatalogFilter(e.target.value)}
            className="block mt-1 w-full max-w-sm min-h-11 px-3 bg-port-bg border border-port-border rounded-lg text-sm text-port-text" />
        </label>
        {videos.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-port-text-muted flex items-center gap-2"><Film className="w-3 h-3" /> Video models ({videos.length})</h3>
            <div className="space-y-2">{videos.map(renderRegistryRow)}</div>
          </div>
        )}
        {images.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-port-text-muted flex items-center gap-2"><ImageIcon className="w-3 h-3" /> Image models ({images.length})</h3>
            <div className="space-y-2">{images.map(renderRegistryRow)}</div>
          </div>
        )}
        {registryState.error && (
          <ListLoadError what="the model catalog" error={registryState.error} onRetry={loadRegistry} retrying={registryState.loading} />
        )}
        {registryState.loading && !registryState.error && <BrailleSpinner text="Loading the model catalog" />}
        {catalogReady && !hasEntries && (
          <p className="text-xs text-port-text-muted">No models in the catalog yet — use Add Model to register a Hugging Face repository.</p>
        )}
        {catalogReady && hasEntries && !videos.length && !images.length && (
          <p role="status" className="text-sm text-port-text-muted">No models match this filter.</p>
        )}
      </div>

      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-3">
        <h2 id="media-encoders" tabIndex={-1} className="text-sm font-medium text-port-text flex items-center gap-2">
          <HardDrive className="w-4 h-4" /> Video text encoders{catalogReady && ` (${textEncoders.length})`}
        </h2>
        {textEncoders.length > 0 && <p className="text-[11px] text-port-text-muted">
          These prompt conditioners change how MiniMax H3 reads a prompt without changing its video weights. Choose one in Video Gen; download substitutes here ahead of time, or delete their weights to reclaim disk space.
        </p>}
        <div className="space-y-2">{textEncoders.map(renderTextEncoderRow)}</div>
      </div>

      <Drawer open={addOpen} onClose={() => setAddOpen(false)} title="Add a base model from Hugging Face" closeLabel="Close Add Model" bodyClassName="space-y-4">
        <form onSubmit={handleAddFromHf} aria-describedby={addError ? 'hf-model-url-error' : undefined} className="space-y-2">
          <label htmlFor="hf-model-url" className="block text-xs text-port-text-muted">
            Hugging Face repo (URL or <code>org/name</code>) — safetensors/MLX models only
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              ref={repoInput}
              readOnly={adding}
              id="hf-model-url"
              type="text"
              value={hfUrl}
              onChange={(e) => { setHfUrl(e.target.value); setAddError(null); }}
              placeholder="e.g. notapalindrome/ltx23-mlx-av-q4"
              aria-invalid={addError ? true : undefined}
              aria-describedby={addError ? 'hf-model-guidance hf-model-url-error' : 'hf-model-guidance'}
              className="flex-1 min-w-0 px-3 py-2 min-h-11 text-sm bg-port-bg border border-port-border rounded-lg text-port-text placeholder:text-port-text-muted"
            />
            <button
              type="submit"
              disabled={adding || !hfUrl.trim()}
              className="port-btn port-btn-tint px-4 py-2 min-h-11 text-sm rounded-lg disabled:opacity-50 flex items-center justify-center gap-1 shrink-0"
            >
              <Plus className="w-4 h-4" /> {adding ? 'Adding…' : 'Add Model'}
            </button>
          </div>
          {addError && (
            <FormAlert as="p" id="hf-model-url-error" className="text-xs text-port-error flex items-start gap-1">
              <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" /> {addError}
            </FormAlert>
          )}
          <p id="hf-model-guidance" className="text-xs text-port-text-muted">
            GGUF-only, arbitrary Wan, and HunyuanVideo repos are refused because this flow cannot register a compatible runtime. For a GGUF LTX build, use the native MLX Q4 model instead.
          </p>
        </form>

        <details className="bg-port-card border border-port-border rounded-xl p-5">
          <summary className="cursor-pointer text-sm font-medium text-port-text pointer-coarse:min-h-11 pointer-coarse:content-center">Request new model or method support</summary>
          <form onSubmit={requestSupport} className="mt-3 space-y-3">
            <p className="text-xs text-port-text-muted">Ask an agent to research compatibility, implement support, and open a PortOS PR with a shipped catalog option. This queues AI-backed work using your configured Chief of Staff provider; progress appears in Chief of Staff → Tasks.</p>
            <label htmlFor="support-kind" className="block text-xs text-port-text-muted">Generation type</label>
            <select id="support-kind" value={supportKind} disabled={requestingSupport} onChange={e => setSupportKind(e.target.value)} className="bg-port-bg border border-port-border rounded p-2 text-port-text pointer-coarse:min-h-11">
              <option value="image">Image</option><option value="video">Video</option>
            </select>
            <label htmlFor="model-support-request" className="block text-xs text-port-text-muted">Model or method, source links, and desired capabilities</label>
            <LimitedTextarea id="model-support-request" value={supportRequest} disabled={requestingSupport} onChange={e => setSupportRequest(e.target.value)} limit={REQUEST_LIMIT} rows={3} className="w-full bg-port-bg border border-port-border rounded p-2 text-port-text" />
            <button type="submit" disabled={requestingSupport || supportRequest.trim().length < 3 || isTextOverLimit(supportRequest, REQUEST_LIMIT)} className="port-btn port-btn-tint px-4 py-2 pointer-coarse:min-h-11 text-sm rounded disabled:opacity-50">{requestingSupport ? 'Queuing…' : 'Investigate and open PR'}</button>
            {supportTask && <p role="status" className="text-sm text-port-success">{supportTask.duplicate ? 'Existing request found' : 'Request queued'}: {supportTask.id}. <Link to="/cos/tasks" className="underline">View tasks in Chief of Staff</Link></p>}
          </form>
        </details>
      </Drawer>

      {data?.hubDir && (
        <p className="text-xs text-port-text-muted">
          Hugging Face cache: <code className="text-port-text-muted">{data.hubDir}</code>
        </p>
      )}

      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-3">
        <h2 id="media-cache" tabIndex={-1} className="text-sm font-medium text-port-text flex items-center gap-2">
          <HardDrive className="w-4 h-4" /> Other cached weights{hubRead && catalogReady ? ` (${unclaimedCached.length})` : ''}
        </h2>
        <p className="text-[11px] text-port-text-muted">
          Downloads with no catalog entry, such as models you removed from the catalog above. Text encoders and catalog-model weights are deleted from their own rows.
        </p>
        {!data || registryState.loading ? (
          <BrailleSpinner text="Reading the Hugging Face cache" />
        ) : registryState.error ? (
          <p className="text-xs text-port-text-muted">PortOS needs the model catalog to tell which downloads belong here.</p>
        ) : !hubRead ? (
          <p className="text-xs text-port-text-muted">The Hugging Face cache could not be read.</p>
        ) : unclaimedCached.length === 0 ? (
          <p className="text-xs text-port-text-muted">Nothing here — every cached download belongs to a model in the catalog above.</p>
        ) : (
          <div className="space-y-2">
            {unclaimedCached.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-port-bg border border-port-border rounded-lg p-3">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-port-text truncate">{m.label || m.repo}</div>
                  <div className="text-xs text-port-text-muted truncate">{m.repo}</div>
                </div>
                <span className="text-sm text-port-text-muted shrink-0">{m.sizeHuman}</span>
                <DeleteAction
                  confirm={deleteConfirm}
                  confirmKey={`cache:${m.id}`}
                  prompt={`Delete ${m.sizeHuman}?`}
                  ariaLabel={`Confirm deleting cached weights for ${m.label || m.repo}`}
                  itemName={m.label || m.repo}
                  label="Delete"
                  busy={busy === m.id}
                  onConfirm={() => handleDeleteModel(m.id)}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-3">
        <h2 id="media-loras" tabIndex={-1} className="text-sm font-medium text-port-text flex items-center gap-2">
          <Film className="w-4 h-4" /> LoRAs{data && data.diskUsage?.loras !== null ? ` (${data.loras.length})` : ''}
        </h2>
        {!data ? (
          <BrailleSpinner text="Reading the LoRA folder" />
        ) : data.diskUsage?.loras === null ? (
          <p className="text-xs text-port-text-muted">The LoRA folder could not be read. If it is on an external drive, connect the drive and reload the page.</p>
        ) : data.loras.length === 0 ? (
          <p className="text-xs text-port-text-muted">
            Drop <code className="text-port-text-muted">.safetensors</code> LoRA files into <code className="text-port-text-muted">data/loras/</code> and they'll show up here for use in Image Gen.
          </p>
        ) : (
          <div className="space-y-2">
            {data.loras.map((l) => (
              <div key={l.filename} className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-port-bg border border-port-border rounded-lg p-3">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-port-text truncate">{l.name}</div>
                  <div className="text-xs text-port-text-muted truncate">{l.filename}</div>
                </div>
                <span className="text-sm text-port-text-muted shrink-0">{l.sizeHuman}</span>
                <DeleteAction
                  confirm={deleteConfirm}
                  confirmKey={`lora:${l.filename}`}
                  prompt={`Delete ${l.sizeHuman}?`}
                  ariaLabel={`Confirm deleting LoRA ${l.name}`}
                  itemName={l.name}
                  label="Delete"
                  busy={busy === l.filename}
                  onConfirm={() => handleDeleteLora(l.filename)}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
    </ModelScanProvider>
  );
}
