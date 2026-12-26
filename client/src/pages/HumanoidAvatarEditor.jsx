import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { lazyWithReload } from '../lib/lazyWithReload';
import { AlertTriangle, Check, Link2, Plus, RefreshCw, Sparkles, Trash2, Upload, User, X } from '../components/icons';
import toast from '../components/ui/Toast';
import PageSkeleton from '../components/ui/PageSkeleton';
import UseInVoiceCall from '../components/voice/UseInVoiceCall.jsx';
import {
  attachHumanoidAvatarToCast,
  createHumanoidAvatar,
  deleteHumanoidAvatar,
  getHumanoidAvatarPresets,
  getMpfb2Status,
  installMpfb2,
  importMetaHumanAvatar,
  listHumanoidAvatars,
  instructHumanoidAvatar,
  updateHumanoidAvatar,
} from '../services/apiHumanoidAvatars.js';
import { listCatalogIngredients } from '../services/apiCatalog.js';

const GlbViewer = lazyWithReload(() => import('../components/media/GlbViewer'));

const SKIN_SWATCHES = ['#f1d5c2', '#e6be9f', '#d8a98a', '#be8b62', '#9b6745', '#6b442d', '#4a2c1c'];
const HAIR_SWATCHES = ['#1c1d21', '#3b2820', '#7a3320', '#d9b566', '#cfd4dc', '#2b6cb0', '#9e2626'];

const SECTIONS = [
  { id: 'body', label: 'Body' },
  { id: 'face', label: 'Face & Skin' },
  { id: 'hair', label: 'Hair' },
  { id: 'outfit', label: 'Outfit' },
];

const METAHUMAN_LICENSE_NOTICE = 'Created with MetaHuman (Epic). Use under the Unreal Engine EULA; not for AI training.';
const DEFAULT_MAX_UPLOAD_BYTES = 41 * 1024 * 1024;

const formatLabel = (value) => String(value || '').replace(/_/g, ' ');

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file'));
    reader.readAsDataURL(file);
  });
}

function SliderField({ label, value, min = 0, max = 1, step = 0.02, unit = '', onChange }) {
  const display = unit ? `${value}${unit}` : `${Math.round(value * 100)}%`;
  return (
    <label className="block space-y-1">
      <div className="flex items-center justify-between text-xs text-port-text">
        <span>{label}</span>
        <span className="font-mono text-port-text-muted">{display}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-port-accent"
      />
    </label>
  );
}

function ColorRow({ label, value, swatches = [], onChange }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs text-port-text">
        <span>{label}</span>
        <span className="font-mono text-port-text-muted">{value}</span>
      </div>
      <div className="flex items-center gap-1.5 flex-wrap">
        {swatches.map((hex) => (
          <button
            key={hex}
            type="button"
            aria-label={`${label} ${hex}`}
            onClick={() => onChange(hex)}
            style={{ backgroundColor: hex }}
            className={`w-5 h-5 rounded-full border ${value?.toLowerCase() === hex ? 'border-white ring-2 ring-port-accent' : 'border-port-border'}`}
          />
        ))}
        <input
          type="color"
          aria-label={label}
          value={value || '#808080'}
          onChange={(e) => onChange(e.target.value)}
          className="w-7 h-6 rounded border border-port-border bg-transparent cursor-pointer"
        />
      </div>
    </div>
  );
}

export default function HumanoidAvatarEditor() {
  const [presetsData, setPresetsData] = useState(null);
  const [avatars, setAvatars] = useState([]);
  const [castList, setCastList] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [draftSpec, setDraftSpec] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [backend, setBackend] = useState('auto');
  const [mpfb2Status, setMpfb2Status] = useState(null);
  const [installingMpfb2, setInstallingMpfb2] = useState(false);
  const backendOfAvatar = (avatar) => avatar?.build?.requestedBackend || avatar?.build?.backend || 'auto';
  const [activeSection, setActiveSection] = useState('body');
  const [instructions, setInstructions] = useState('');
  const [lastFeedback, setLastFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showMetaHumanImport, setShowMetaHumanImport] = useState(false);
  const [mhFile, setMhFile] = useState(null);
  const [mhSourcePath, setMhSourcePath] = useState('');
  const [mhName, setMhName] = useState('');
  const [mhCastId, setMhCastId] = useState('');
  const [mhError, setMhError] = useState('');

  const selectedAvatar = avatars.find((a) => a.id === selectedId) || null;
  const isMetaHuman = selectedAvatar?.build?.backend === 'metahuman';

  const loadInitial = useCallback(async () => {
    setLoading(true);
    try {
      const [presetsRes, listRes] = await Promise.all([
        getHumanoidAvatarPresets({ silent: true }),
        listHumanoidAvatars({}, { silent: true }),
      ]);
      const castRes = await listCatalogIngredients({ type: 'character', limit: 100, silent: true }).catch(() => null);
      setPresetsData(presetsRes);
      const loadedAvatars = listRes?.avatars || [];
      setCastList(castRes?.items || castRes?.ingredients || []);
      if (loadedAvatars.length > 0) {
        setAvatars(loadedAvatars);
        selectedIdRef.current = loadedAvatars[0].id;
        setSelectedId(loadedAvatars[0].id);
        replaceDraft(loadedAvatars[0].spec);
        setBackend(backendOfAvatar(loadedAvatars[0]));
      } else if (presetsRes?.presets?.length) {
        // Seed a first avatar from the first preset so the user lands on a live 3D character.
        const initialPreset = presetsRes.presets.find((p) => p.spec?.style === 'realistic') || presetsRes.presets[0];
        const created = await createHumanoidAvatar({ spec: initialPreset.spec, backend: 'auto', allowDownload: false }, { silent: true });
        setAvatars([created.avatar]);
        selectedIdRef.current = created.avatar.id;
        setSelectedId(created.avatar.id);
        replaceDraft(created.avatar.spec);
        setBackend(backendOfAvatar(created.avatar));
      }
    } catch (err) {
      toast.error(err?.message || 'Failed to load humanoid avatars');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (backend !== 'mpfb2' && backend !== 'makehuman') return;
    let cancelled = false;
    getMpfb2Status({ silent: true })
      .then((res) => { if (!cancelled) setMpfb2Status(res); })
      .catch(() => { if (!cancelled) setMpfb2Status(null); });
    return () => { cancelled = true; };
  }, [backend]);

  const handleInstallMpfb2 = async () => {
    setInstallingMpfb2(true);
    try {
      const res = await installMpfb2({ includeStarterPacks: true });
      if (res?.status) setMpfb2Status(res.status);
      toast.success('MPFB2 and CC0 MakeHuman assets installed');
    } catch (err) {
      toast.error(err?.message || 'Failed to install MPFB2');
    } finally {
      setInstallingMpfb2(false);
    }
  };

  // Mirrors draftSpec synchronously so a request that finishes later can see
  // edits made while it was in flight.
  const draftRef = useRef(null);
  // Which avatar the draft belongs to, readable from a late response.
  const selectedIdRef = useRef(null);
  const replaceDraft = (spec) => {
    draftRef.current = spec;
    setDraftSpec(spec);
  };

  const selectAvatar = (avatar) => {
    selectedIdRef.current = avatar.id;
    setSelectedId(avatar.id);
    replaceDraft(avatar.spec);
    setBackend(backendOfAvatar(avatar));
    setDirty(false);
    setLastFeedback('');
  };

  // `visual: false` for the Cast target: picking who to attach to does not
  // change the model, so it must not mark the build dirty.
  const patchDraft = (section, key, value, { visual = true } = {}) => {
    const prev = draftRef.current;
    if (!prev) return;
    replaceDraft(section ? { ...prev, [section]: { ...prev[section], [key]: value } } : { ...prev, [key]: value });
    if (visual) setDirty(true);
  };

  // Apply a server spec after a save, instruction or attach without throwing
  // away edits made after `submitted` was sent. If the draft moved on, keep it
  // and stay dirty unless it already matches what the server stored.
  const settleDraft = (avatarId, submitted, serverSpec) => {
    // A response for an avatar that is no longer selected must not touch the
    // draft now on screen. Its result is already stored in `avatars`.
    if (selectedIdRef.current !== avatarId) return;
    const current = draftRef.current;
    if (submitted && current && JSON.stringify(current) !== JSON.stringify(submitted)) {
      setDirty(JSON.stringify(current) !== JSON.stringify(serverSpec));
      return;
    }
    replaceDraft(serverSpec);
    setDirty(false);
  };

  const handleSaveBuild = async (overrideSpec = null) => {
    if (!selectedId) return;
    const avatarId = selectedId;
    const specToSave = overrideSpec || draftSpec;
    setBusy(true);
    try {
      const res = await updateHumanoidAvatar(avatarId, { spec: specToSave, backend }, { silent: true });
      setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
      settleDraft(avatarId, specToSave, res.avatar.spec);
      setBackend(backendOfAvatar(res.avatar));
      toast.success(isMetaHuman ? 'Saved avatar details' : 'Rebuilt rigged humanoid GLB');
    } catch (err) {
      toast.error(err?.message || 'Failed to rebuild avatar');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateNew = async (presetSpec = null) => {
    setBusy(true);
    try {
      const res = await createHumanoidAvatar({ spec: presetSpec || presetsData?.defaultSpec || {}, backend }, { silent: true });
      setAvatars((prev) => [res.avatar, ...prev]);
      selectAvatar(res.avatar);
      toast.success(`Created ${res.avatar.spec.name}`);
    } catch (err) {
      toast.error(err?.message || 'Failed to create avatar');
    } finally {
      setBusy(false);
    }
  };

  const handleImportMetaHuman = async (e) => {
    e.preventDefault();
    setMhError('');
    const trimmedPath = mhSourcePath.trim();
    if (!mhFile && !trimmedPath) {
      setMhError('Select a .glb or .fbx file, or enter a local file path.');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        ...(mhName.trim() ? { name: mhName.trim() } : {}),
        ...(mhCastId ? { castIngredientId: mhCastId } : {}),
      };
      if (mhFile) {
        const maxUploadBytes = presetsData?.limits?.maxBase64UploadBytes || DEFAULT_MAX_UPLOAD_BYTES;
        if (mhFile.size > maxUploadBytes) {
          const maxMiB = Math.floor(maxUploadBytes / (1024 * 1024));
          setMhError(`File exceeds the ${maxMiB} MiB browser upload limit. Use the local file path option below for larger exports.`);
          setBusy(false);
          return;
        }
        payload.filename = mhFile.name;
        payload.dataBase64 = await readFileAsBase64(mhFile);
      } else {
        payload.sourcePath = trimmedPath;
      }
      const res = await importMetaHumanAvatar(payload, { silent: true });
      setAvatars((prev) => [res.avatar, ...prev]);
      selectAvatar(res.avatar);
      setShowMetaHumanImport(false);
      setMhFile(null);
      setMhSourcePath('');
      setMhName('');
      setMhCastId('');
      toast.success(`Imported MetaHuman "${res.avatar.spec.name}"`);
    } catch (err) {
      const msg = err?.message || 'Failed to import MetaHuman';
      setMhError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyPreset = async (preset) => {
    if (!selectedId) return handleCreateNew(preset.spec);
    const merged = { ...preset.spec, castIngredientId: draftSpec?.castIngredientId || null };
    replaceDraft(merged);
    await handleSaveBuild(merged);
  };

  const handleInstruct = async (e) => {
    e.preventDefault();
    const prompt = instructions.trim();
    if (!prompt || !selectedId) return;
    const avatarId = selectedId;
    const submitted = draftRef.current;
    setBusy(true);
    try {
      // Send the current draft with the instruction so unsaved slider or color
      // edits are kept and the instruction is applied on top of them.
      const res = await instructHumanoidAvatar(avatarId, { spec: submitted, instructions: prompt, backend }, { silent: true });
      setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
      settleDraft(avatarId, submitted, res.avatar.spec);
      setLastFeedback(res.instructionResult?.summary || 'Updated avatar from instructions.');
      setInstructions('');
    } catch (err) {
      toast.error(err?.message || 'Failed to apply instructions');
    } finally {
      setBusy(false);
    }
  };

  const handleAttachToCast = async () => {
    if (!selectedId || !draftSpec?.castIngredientId) return;
    const avatarId = selectedId;
    const submitted = draftSpec;
    setBusy(true);
    try {
      // Attach uploads the saved GLB. Unsaved edits are saved and rebuilt first,
      // so the Cast entry gets what the preview shows and the draft is kept.
      if (dirty) {
        const saved = await updateHumanoidAvatar(avatarId, { spec: submitted }, { silent: true });
        setAvatars((prev) => prev.map((a) => (a.id === saved.avatar.id ? saved.avatar : a)));
      }
      const res = await attachHumanoidAvatarToCast(avatarId, { castIngredientId: submitted.castIngredientId }, { silent: true });
      setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
      settleDraft(avatarId, submitted, res.avatar.spec);
      toast.success('Attached rigged avatar GLB to Cast catalog entry');
    } catch (err) {
      toast.error(err?.message || 'Failed to attach avatar to Cast');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedId) return;
    const avatarId = selectedId;
    setBusy(true);
    try {
      await deleteHumanoidAvatar(avatarId, { silent: true });
      const remaining = avatars.filter((a) => a.id !== avatarId);
      setAvatars(remaining);
      if (remaining.length > 0) {
        selectAvatar(remaining[0]);
      } else {
        selectedIdRef.current = null;
        setSelectedId(null);
        replaceDraft(null);
      }
      toast.success('Deleted avatar');
    } catch (err) {
      toast.error(err?.message || 'Failed to delete avatar');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <PageSkeleton label="Loading humanoid avatars" />;
  }

  const options = presetsData?.options || {};

  return (
    <div className="h-full flex flex-col lg:flex-row gap-4 p-4 overflow-hidden" data-testid="humanoid-avatar-editor">
      {/* Left column: Controls */}
      <aside className="w-full lg:w-[400px] shrink-0 flex flex-col gap-3 overflow-y-auto pr-1">
        {/* Every draft control, including the avatar selector, is disabled while a
            request is pending, so a late response cannot land on edits or on a
            different avatar. */}
        <fieldset disabled={busy} className="contents">
        {/* Avatar picker & actions */}
        <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-sm font-medium text-port-text">
              <User size={15} className="text-port-accent" />
              <span>Humanoid Avatars</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => { setShowMetaHumanImport((v) => !v); setMhError(''); }}
                disabled={busy}
                data-testid="toggle-metahuman-import"
                className={`port-btn text-xs px-2 py-1 ${showMetaHumanImport ? 'port-btn-primary' : 'port-btn-secondary'}`}
              >
                <Upload size={13} /> Import MetaHuman
              </button>
              <button
                type="button"
                onClick={() => handleCreateNew()}
                disabled={busy}
                className="port-btn port-btn-secondary text-xs px-2 py-1"
              >
                <Plus size={13} /> New
              </button>
              {selectedId && (
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={busy}
                  aria-label="Delete avatar"
                  className="port-btn port-btn-ghost pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-hit-target-24 text-xs px-2 py-1 text-port-text-muted hover:text-port-error"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>

          {avatars.length > 0 && (
            <select
              aria-label="Select avatar"
              value={selectedId || ''}
              onChange={(e) => {
                const found = avatars.find((a) => a.id === e.target.value);
                if (found) selectAvatar(found);
              }}
              className="w-full bg-port-bg border border-port-border rounded px-2.5 py-1.5 text-xs text-port-text"
            >
              {avatars.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.spec.name} ({a.build?.backend === 'metahuman' ? 'MetaHuman' : a.spec.style})
                </option>
              ))}
            </select>
          )}

          {/* Presets */}
          {presetsData?.presets?.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] text-port-text-muted">Starter presets</div>
              <div className="flex flex-wrap gap-1.5">
                {presetsData.presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={busy}
                    onClick={() => handleApplyPreset(preset)}
                    title={preset.description}
                    className="px-2 py-1 rounded text-[11px] bg-port-bg border border-port-border text-port-text hover:border-port-accent"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* MetaHuman Import panel */}
        {showMetaHumanImport && (
          <form
            onSubmit={handleImportMetaHuman}
            data-testid="metahuman-import-panel"
            className="bg-port-card border border-port-accent/50 rounded-lg p-3 space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-port-text">
                <Upload size={14} className="text-port-accent" />
                <span>Import MetaHuman (.glb or .fbx)</span>
              </div>
              <button
                type="button"
                aria-label="Close MetaHuman import"
                onClick={() => setShowMetaHumanImport(false)}
                className="text-port-text-muted hover:text-port-text p-0.5 min-h-[44px] min-w-[44px] flex items-center justify-center"
              >
                <X size={13} />
              </button>
            </div>

            <label className="block space-y-1">
              <span className="text-[11px] text-port-text-muted">
                Upload exported MetaHuman (.glb or .fbx, up to {Math.floor((presetsData?.limits?.maxBase64UploadBytes || DEFAULT_MAX_UPLOAD_BYTES) / (1024 * 1024))} MiB)
              </span>
              <input
                type="file"
                accept=".glb,.fbx"
                aria-invalid={Boolean(mhError)}
                aria-describedby={mhError ? 'metahuman-import-error' : undefined}
                aria-label="Upload MetaHuman file"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  setMhFile(f);
                  if (f && !mhName.trim()) {
                    setMhName(f.name.replace(/\.(glb|fbx)$/i, '').replace(/[_-]+/g, ' '));
                  }
                  if (f) setMhSourcePath('');
                }}
                className="w-full text-xs text-port-text file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:text-xs file:bg-port-bg file:text-port-text hover:file:bg-port-border"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] text-port-text-muted">Or local file path (for large exports on this machine)</span>
              <input
                type="text"
                aria-label="MetaHuman local file path"
                aria-invalid={Boolean(mhError)}
                aria-describedby={mhError ? 'metahuman-import-error' : undefined}
                value={mhSourcePath}
                onChange={(e) => {
                  setMhSourcePath(e.target.value);
                  if (e.target.value.trim()) setMhFile(null);
                }}
                placeholder="/Users/you/MetaHumans/character.glb"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text placeholder:text-port-text-muted"
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-port-text-muted">Avatar name</span>
                <input
                  type="text"
                  aria-label="MetaHuman avatar name"
                  value={mhName}
                  onChange={(e) => setMhName(e.target.value)}
                  placeholder="Optional display name"
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text placeholder:text-port-text-muted"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] text-port-text-muted">Link to Cast</span>
                <select
                  aria-label="MetaHuman Cast link"
                  value={mhCastId}
                  onChange={(e) => setMhCastId(e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
                >
                  <option value="">Unlinked</option>
                  {castList.map((item) => (
                    <option key={item.id} value={item.id}>{item.name || item.title || item.id}</option>
                  ))}
                </select>
              </label>
            </div>

            {mhError && (
              <p id="metahuman-import-error" className="text-[11px] text-port-error" role="alert">{mhError}</p>
            )}

            <button
              type="submit"
              disabled={busy || (!mhFile && !mhSourcePath.trim())}
              className="port-btn port-btn-primary w-full justify-center text-xs py-1.5"
            >
              <Upload size={13} />
              {busy ? 'Importing MetaHuman…' : 'Import MetaHuman'}
            </button>

            <p className="text-[10px] text-port-text-muted leading-snug" data-testid="metahuman-license-note">
              {presetsData?.metahumanLicenseNotice || METAHUMAN_LICENSE_NOTICE}
            </p>
          </form>
        )}

        {/* Instruct Agent box (procedural avatars only) */}
        {draftSpec && !isMetaHuman && (
          <form onSubmit={handleInstruct} className="bg-port-card border border-port-border rounded-lg p-3 space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-port-text">
              <Sparkles size={14} className="text-port-accent" />
              <span>Instruct agent to customize</span>
            </div>
            <div className="flex gap-1.5">
              <input
                type="text"
                aria-label="Instruct agent to customize avatar"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="e.g. tall woman in her 40s, short silver hair, leather jacket, stylized"
                className="flex-1 bg-port-bg border border-port-border rounded px-2.5 py-1.5 text-xs text-port-text placeholder:text-port-text-muted"
              />
              <button
                type="submit"
                disabled={busy || !instructions.trim()}
                className="port-btn port-btn-primary text-xs px-3 py-1.5 shrink-0"
              >
                Apply
              </button>
            </div>
            {lastFeedback && (
              <p className="text-[11px] text-port-accent" data-testid="instruction-feedback">{lastFeedback}</p>
            )}
          </form>
        )}

        {/* Cast Catalog Link */}
        {draftSpec && (
          <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between text-xs font-medium text-port-text">
              <span className="flex items-center gap-1.5">
                <Link2 size={14} className="text-port-accent" />
                Cast Catalog Link
              </span>
              {selectedAvatar?.castMediaKey && (
                <span className="inline-flex items-center gap-1 text-[10px] text-port-success">
                  <Check size={11} /> Attached
                </span>
              )}
            </div>
            <div className="flex gap-1.5">
              <select
                aria-label="Cast catalog entry"
                value={draftSpec.castIngredientId || ''}
                onChange={(e) => patchDraft(null, 'castIngredientId', e.target.value || null, { visual: false })}
                className="flex-1 bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-port-text"
              >
                <option value="">Unlinked</option>
                {castList.map((item) => (
                  <option key={item.id} value={item.id}>{item.name || item.title || item.id}</option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy || !draftSpec.castIngredientId}
                onClick={handleAttachToCast}
                className="port-btn port-btn-secondary text-xs px-2.5 py-1.5 shrink-0"
              >
                Attach to Cast
              </button>
            </div>
          </div>
        )}

        {/* MetaHuman Import Details */}
        {draftSpec && isMetaHuman && (
          <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-2.5" data-testid="metahuman-details-card">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-port-text">MetaHuman Character</span>
              <span className="px-1.5 py-0.5 rounded text-[10px] bg-port-accent/20 text-port-accent border border-port-accent/40">
                MetaHuman
              </span>
            </div>

            <div className="block space-y-1">
              <label htmlFor="metahuman-avatar-name" className="block text-[11px] text-port-text-muted">Name</label>
              <div className="flex gap-1.5">
                <input
                  id="metahuman-avatar-name"
                  type="text"
                  value={draftSpec.name}
                  onChange={(e) => patchDraft(null, 'name', e.target.value)}
                  className="flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
                />
                <button
                  type="button"
                  disabled={busy || !dirty}
                  onClick={() => handleSaveBuild()}
                  className="port-btn port-btn-secondary text-xs px-2.5 py-1 shrink-0"
                >
                  Save
                </button>
              </div>
            </div>

            <div className="text-[11px] text-port-text space-y-1 bg-port-bg/60 border border-port-border rounded p-2">
              <div>
                Skeleton: <strong className="text-port-text">{selectedAvatar.build.skeleton}</strong>
                {' '}({selectedAvatar.build.mappedJointCount ?? 0}/17 joints mapped · {selectedAvatar.build.boneCount ?? 0} bones)
              </div>
              <div>
                Face morphs: <strong className="text-port-text">{Object.keys(selectedAvatar.build.mappedMorphs || {}).length}/19</strong> OpenXR
                {' '}({selectedAvatar.build.morphFormat || 'none'} · {selectedAvatar.build.sourceMorphCount ?? 0} source shapes)
              </div>
              <div className="flex items-center gap-1.5">
                {selectedAvatar.build.voiceLipSyncReady ? (
                  <span className="inline-flex items-center gap-1 text-port-success">
                    <Check size={11} /> Voice lip sync & visemes wired
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-port-warning">
                    <AlertTriangle size={11} />{' '}
                    {selectedAvatar.build.lipSyncStatus === 'partial'
                      ? 'Partial face morphs (lip sync incomplete)'
                      : 'No face morphs detected for lip sync'}
                  </span>
                )}
              </div>
              {selectedAvatar.build.sourceFilename && (
                <div className="text-port-text-muted">
                  Source: {selectedAvatar.build.sourceFilename} ({String(selectedAvatar.build.sourceFormat || 'glb').toUpperCase()})
                </div>
              )}
            </div>

            {selectedAvatar.build.warnings?.length > 0 && (
              <ul className="text-[11px] text-port-warning space-y-0.5 list-disc list-inside">
                {selectedAvatar.build.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}

            <p className="text-[10px] text-port-text-muted leading-snug" data-testid="metahuman-license-note">
              {selectedAvatar.build.licenseNotice || METAHUMAN_LICENSE_NOTICE}
            </p>
          </div>
        )}

        {/* Parametric Sliders */}
        {draftSpec && !isMetaHuman && (
          <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-port-text-muted">Name</span>
                <input
                  type="text"
                  value={draftSpec.name}
                  onChange={(e) => patchDraft(null, 'name', e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
                />
              </label>
              <div className="space-y-1">
                <div className="text-[11px] text-port-text-muted">Style</div>
                <div className="grid grid-cols-2 gap-1">
                  {(options.styles || ['realistic', 'stylized']).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => patchDraft(null, 'style', st)}
                      className={`px-2 py-1 rounded text-xs capitalize border ${draftSpec.style === st
                        ? 'bg-port-accent/20 border-port-accent text-port-text'
                        : 'bg-port-bg border-port-border text-port-text-muted'}`}
                    >
                      {st}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <label className="block space-y-1">
              <span className="text-[11px] text-port-text-muted">Body backend</span>
              <select
                aria-label="Body backend"
                value={backend}
                onChange={(e) => {
                  setBackend(e.target.value);
                  setDirty(true);
                }}
                className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
              >
                <option value="auto">Auto (MPFB2 / MHR realistic · Procedural stylized)</option>
                <option value="mhr">Meta MHR v1.2.2 (Realistic)</option>
                <option value="mpfb2">MakeHuman / MPFB2 (Blender CC0)</option>
                <option value="procedural">Procedural (MIT)</option>
              </select>
            </label>

            {(backend === 'mpfb2' || backend === 'makehuman') && mpfb2Status && (
              <div className="text-[11px] bg-port-bg/60 border border-port-border rounded p-2 space-y-1.5" data-testid="mpfb2-status-banner">
                {mpfb2Status.ready ? (
                  <div className="flex items-center gap-1.5 text-port-success">
                    <Check size={12} />
                    <span>{mpfb2Status.detail}</span>
                  </div>
                ) : (
                  <>
                    <div className="flex items-start gap-1.5 text-port-warning">
                      <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                      <span>{mpfb2Status.detail}</span>
                    </div>
                    {mpfb2Status.reason !== 'rigging-runtime-unavailable' && (
                      <button
                        type="button"
                        disabled={installingMpfb2}
                        onClick={handleInstallMpfb2}
                        className="port-btn port-btn-secondary text-[11px] px-2 py-1"
                      >
                        {installingMpfb2 ? 'Installing MPFB2…' : 'Install MPFB2 + CC0 Assets'}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

            {selectedAvatar?.build?.fallbackFrom && (
              <div className="text-[11px] text-port-warning bg-port-bg/60 border border-port-border rounded px-2 py-1.5">
                Fell back from {selectedAvatar.build.fallbackFrom} to {selectedAvatar.build.backend}
                {selectedAvatar.build.fallbackReason ? `: ${selectedAvatar.build.fallbackReason}` : ''}
              </div>
            )}

            {/* Section tabs */}
            <div className="flex gap-1 border-b border-port-border pb-2">
              {SECTIONS.map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => setActiveSection(sec.id)}
                  className={`px-2.5 py-1 rounded text-xs ${activeSection === sec.id
                    ? 'bg-port-accent text-port-on-accent'
                    : 'text-port-text-muted hover:text-port-text'}`}
                >
                  {sec.label}
                </button>
              ))}
            </div>

            {activeSection === 'body' && (
              <div className="space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-xs text-port-text">Presentation</span>
                  <select
                    value={draftSpec.body.presentation}
                    onChange={(e) => patchDraft('body', 'presentation', e.target.value)}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text capitalize"
                  >
                    {(options.presentations || ['neutral', 'feminine', 'masculine']).map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                </label>
                <SliderField label="Height" value={draftSpec.body.heightCm} min={135} max={215} step={1} unit=" cm" onChange={(v) => patchDraft('body', 'heightCm', v)} />
                <SliderField label="Age" value={draftSpec.body.age} min={18} max={85} step={1} unit=" yrs" onChange={(v) => patchDraft('body', 'age', v)} />
                <SliderField label="Build" value={draftSpec.body.build} onChange={(v) => patchDraft('body', 'build', v)} />
                <SliderField label="Shoulders" value={draftSpec.body.shoulders} onChange={(v) => patchDraft('body', 'shoulders', v)} />
                <SliderField label="Waist" value={draftSpec.body.waist} onChange={(v) => patchDraft('body', 'waist', v)} />
                <SliderField label="Hips" value={draftSpec.body.hips} onChange={(v) => patchDraft('body', 'hips', v)} />
                <SliderField label="Limb length" value={draftSpec.body.limbLength} onChange={(v) => patchDraft('body', 'limbLength', v)} />
              </div>
            )}

            {activeSection === 'face' && (
              <div className="space-y-2.5">
                <ColorRow label="Skin tone" value={draftSpec.skin.tone} swatches={SKIN_SWATCHES} onChange={(v) => patchDraft('skin', 'tone', v)} />
                <SliderField label="Skin roughness" value={draftSpec.skin.roughness} min={0.2} max={0.95} onChange={(v) => patchDraft('skin', 'roughness', v)} />
                <ColorRow label="Eye color" value={draftSpec.face.eyeColor} swatches={['#4b6b8a', '#2d6e47', '#5c4b3b', '#36c2cf', '#b57b28']} onChange={(v) => patchDraft('face', 'eyeColor', v)} />
                <SliderField label="Eye size" value={draftSpec.face.eyeSize} onChange={(v) => patchDraft('face', 'eyeSize', v)} />
                <SliderField label="Jaw width" value={draftSpec.face.jawWidth} onChange={(v) => patchDraft('face', 'jawWidth', v)} />
                <SliderField label="Cheekbones" value={draftSpec.face.cheekbones} onChange={(v) => patchDraft('face', 'cheekbones', v)} />
                <SliderField label="Brow depth" value={draftSpec.face.browDepth} onChange={(v) => patchDraft('face', 'browDepth', v)} />
                <SliderField label="Nose length" value={draftSpec.face.noseLength} onChange={(v) => patchDraft('face', 'noseLength', v)} />
              </div>
            )}

            {activeSection === 'hair' && (
              <div className="space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-xs text-port-text">Hair style</span>
                  <select
                    value={draftSpec.hair.style}
                    onChange={(e) => patchDraft('hair', 'style', e.target.value)}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text capitalize"
                  >
                    {(options.hairStyles || ['short', 'medium', 'long', 'bob', 'buzz', 'afro', 'ponytail', 'bald']).map((h) => (
                      <option key={h} value={h}>{h}</option>
                    ))}
                  </select>
                </label>
                <ColorRow label="Hair color" value={draftSpec.hair.color} swatches={HAIR_SWATCHES} onChange={(v) => patchDraft('hair', 'color', v)} />
                <SliderField label="Hair volume" value={draftSpec.hair.volume} onChange={(v) => patchDraft('hair', 'volume', v)} />
              </div>
            )}

            {activeSection === 'outfit' && (
              <div className="space-y-2.5">
                <label className="block space-y-1">
                  <span className="text-xs text-port-text">Top</span>
                  <select
                    value={draftSpec.outfit.top}
                    onChange={(e) => patchDraft('outfit', 'top', e.target.value)}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text capitalize"
                  >
                    {(options.topOutfits || ['jacket', 'leather_jacket', 'tee', 'hoodie', 'suit', 'dress', 'jumpsuit']).map((o) => (
                      <option key={o} value={o}>{formatLabel(o)}</option>
                    ))}
                  </select>
                </label>
                <ColorRow label="Top color" value={draftSpec.outfit.topColor} onChange={(v) => patchDraft('outfit', 'topColor', v)} />
                <label className="block space-y-1">
                  <span className="text-xs text-port-text">Bottom</span>
                  <select
                    value={draftSpec.outfit.bottom}
                    onChange={(e) => patchDraft('outfit', 'bottom', e.target.value)}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text capitalize"
                  >
                    {(options.bottomOutfits || ['jeans', 'trousers', 'skirt', 'shorts', 'none']).map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                </label>
                <ColorRow label="Bottom color" value={draftSpec.outfit.bottomColor} onChange={(v) => patchDraft('outfit', 'bottomColor', v)} />
                <label className="block space-y-1">
                  <span className="text-xs text-port-text">Footwear</span>
                  <select
                    value={draftSpec.outfit.footwear}
                    onChange={(e) => patchDraft('outfit', 'footwear', e.target.value)}
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text capitalize"
                  >
                    {(options.footwear || ['boots', 'sneakers', 'shoes']).map((f) => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </select>
                </label>
                <ColorRow label="Footwear color" value={draftSpec.outfit.footwearColor} onChange={(v) => patchDraft('outfit', 'footwearColor', v)} />
              </div>
            )}

            <button
              type="button"
              disabled={busy || !dirty}
              onClick={() => handleSaveBuild()}
              className="port-btn port-btn-primary w-full justify-center text-xs py-1.5"
            >
              <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
              {dirty ? 'Rebuild 3D Model' : '3D Model Up to Date'}
            </button>
          </div>
        )}
        </fieldset>
      </aside>

      {/* Right column: Live 3D Preview + Studio Lighting */}
      <section className="flex-1 min-h-[420px] flex flex-col gap-2 overflow-y-auto">
        <div className="bg-port-card border border-port-border rounded-lg overflow-clip relative flex-1 min-h-0 flex flex-col">
          {selectedAvatar?.modelUrl ? (
            <Suspense fallback={<div className="h-full flex items-center justify-center text-xs text-port-text-muted">Loading 3D viewer…</div>}>
              <GlbViewer
                src={selectedAvatar.modelUrl}
                filename={`${selectedAvatar.id}.glb`}
                fill
              />
            </Suspense>
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-port-text-muted">
              Create or pick an avatar to preview it in 3D.
            </div>
          )}
        </div>

        {selectedAvatar?.modelUrl && (
          selectedAvatar.build?.voiceLipSyncReady === false ? (
            <p className="text-xs text-port-text-muted">This avatar needs compatible mouth, tongue, and blink controls for Voice Call.</p>
          ) : (
            <UseInVoiceCall source={{ humanoidAvatarId: selectedAvatar.id }}
              camera={isMetaHuman ? selectedAvatar.build.portraitCamera : null} disabled={busy || dirty} />
          )
        )}
        {selectedAvatar?.modelUrl && dirty && selectedAvatar.build?.voiceLipSyncReady !== false && (
          <p className="text-xs text-port-text-muted">Rebuild the model to use your changes in Voice Call.</p>
        )}

        {selectedAvatar?.build?.fallbackFrom && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-port-warning/15 border border-port-warning/40 text-port-warning text-xs"
            data-testid="backend-fallback-notice"
          >
            <span>
              Using <strong>{selectedAvatar.build.backend}</strong> fallback ({selectedAvatar.build.fallbackReason || 'MHR assets not cached locally'}).
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                if (!selectedId || !draftSpec) return;
                setBusy(true);
                try {
                  const res = await updateHumanoidAvatar(selectedId, { spec: draftSpec, backend: 'mhr', allowDownload: true }, { silent: true });
                  setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
                  setDraftSpec(res.avatar.spec);
                  setBackend(backendOfAvatar(res.avatar));
                  toast.success('Downloaded Meta MHR v1.2.2 and rebuilt avatar');
                } catch (err) {
                  toast.error(err?.message || 'Failed to download Meta MHR assets');
                } finally {
                  setBusy(false);
                }
              }}
              className="px-2.5 py-1 rounded bg-port-warning/25 hover:bg-port-warning/40 text-port-warning font-medium"
            >
              Download Meta MHR &amp; rebuild
            </button>
          </div>
        )}

        {selectedAvatar?.build && (
          <div className="space-y-1 px-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-port-text-muted">
              <span>
                Rig: <strong className="text-port-text">{selectedAvatar.build.skeleton} ({selectedAvatar.build.boneCount} bones)</strong>
                {' · '}Voice morphs: <strong className="text-port-text">{selectedAvatar.build.morphCount} OpenXR</strong>
                {' · '}Backend: <strong className="text-port-text">{selectedAvatar.build.backend} ({selectedAvatar.build.license})</strong>
              </span>
              <span>{(selectedAvatar.build.byteLength / 1024).toFixed(0)} KB GLB · Studio lighting ready</span>
            </div>
            {isMetaHuman && (
              <p className="text-[11px] text-port-text-muted">
                {selectedAvatar.build.licenseNotice || METAHUMAN_LICENSE_NOTICE}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
