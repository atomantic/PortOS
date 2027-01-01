import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from '../lib/router/index.js';
import useMounted from '../hooks/useMounted';
import { useSocketResource } from '../hooks/useSocketResource';
import IngredientPicker from '../components/IngredientPicker';
import useDraftExit from '../hooks/useDraftExit';
import { AlertTriangle, Check, ChevronRight, Link2, Plus, Sparkles, Trash2, Upload, User, X } from '../components/icons';
import toast from '../components/ui/Toast';
import PageSkeleton from '../components/ui/PageSkeleton';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import ListLoadError from '../components/ui/ListLoadError';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import CastFitEvidence from '../components/media/CastFitEvidence';
import HumanoidPreview, { HumanoidBuildStatusBanner, HumanoidStarter } from '../components/media/HumanoidPreview';
import { formatBytes } from '../lib/formatters.js';
import { useAvatarLibrary } from '../components/voice/useAvatarLibrary';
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
import { isHumanoidAvatarId } from '../../../server/lib/humanoidAvatars/humanoidAvatarSpec.js';
import { normalizePortraitLook, PORTRAIT_FIT_KEYS, PORTRAIT_IRIS_OPTIONS } from '../../../server/lib/humanoidAvatars/portraitLook.js';
import { isHumanoidVoiceReady } from '../../../server/lib/voice/riggedAvatar.js';
import { listCatalogIngredients, listCatalogIngredientsByIds } from '../services/apiCatalog.js';

const CAST_EVENTS = ['catalog:primitive-changed'];
const CAST_PAGE = 100;

async function loadCast({ signal }) {
  const res = await listCatalogIngredients({ type: 'character', limit: CAST_PAGE, signal, silent: true });
  const items = res?.items ?? res?.ingredients;
  if (!Array.isArray(items)) throw new Error('Invalid Cast list');
  return items;
}

function CastSelector({ cast, value, onChange, onAttach }) {
  const [browsing, setBrowsing] = useState(false);
  const current = cast.data?.find(item => item.id === value);
  // A character linked long ago can be outside the most recent page. Check
  // only that ID before declaring the attachment missing.
  const missingId = cast.data && value && !current ? value : null;
  const older = useSocketResource(async ({ signal }) => {
    const items = await listCatalogIngredientsByIds([missingId], { silent: true, signal });
    return items.find(item => item.id === missingId && item.type === 'character') ?? null;
  }, { resourceKey: missingId, enabled: Boolean(missingId), events: CAST_EVENTS });
  const selected = current ?? (missingId && older.data);
  const checking = cast.loading || (missingId && older.loading);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex gap-1.5">
        <select aria-label={onAttach ? 'Cast catalog entry' : 'MetaHuman Cast link'} value={value || ''}
          onChange={e => onChange(e.target.value)}
          className="min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-port-text">
          <option value="">Unlinked</option>
          {value && !current && (
            <option value={value} disabled={!selected}>
              {selected ? selected.name || selected.title || value : checking ? 'Checking character…' : 'Character unavailable'}
            </option>
          )}
          {cast.data?.map(item => <option key={item.id} value={item.id}>{item.name || item.title || item.id}</option>)}
        </select>
        {onAttach && (
          <button type="button" disabled={!selected || Boolean(cast.error || older.error)} onClick={onAttach}
            className="port-btn port-btn-secondary shrink-0 px-2.5 py-1.5 text-xs">Attach to Cast</button>
        )}
      </div>
      {older.error && <ListLoadError what="linked character" error={older.error} onRetry={older.refetch} />}
      {cast.data?.length >= CAST_PAGE && (
        <button type="button" className="text-xs text-port-accent-text underline" onClick={() => setBrowsing(true)}>Search all Cast</button>
      )}
      {browsing && <IngredientPicker open type="character" onSelect={item => onChange(item.id)} onClose={() => setBrowsing(false)} />}
    </div>
  );
}

const backendOfAvatar = avatar => avatar?.build?.requestedBackend || avatar?.build?.backend || 'auto';

const STYLE_LABELS = { realistic: 'Realistic', stylized: 'Stylized' };

function avatarKind({ build, spec }) {
  if (build.backend === 'metahuman') return isHumanoidVoiceReady(build) ? 'MetaHuman · Voice ready' : 'MetaHuman · Cast only';
  const styleLabel = STYLE_LABELS[spec?.style] || 'Stylized';
  if (build.backend === 'procedural' && spec?.style === 'realistic') {
    return build.fallbackFrom ? 'Realistic · Stylized fallback' : 'Realistic · Stylized';
  }
  return styleLabel;
}

function describeMpfb2Guidance(status) {
  if (!status) return null;
  if (status.ready) {
    return {
      summary: 'MakeHuman realistic body support is ready.',
      canInstall: false,
      installLabel: null,
    };
  }
  switch (status.reason) {
    case 'rigging-runtime-unavailable':
      return {
        summary: 'Enable the 3D rigging runtime in Settings > Features to use MakeHuman realistic bodies.',
        canInstall: false,
        installLabel: null,
      };
    case 'mpfb2-not-installed':
      return {
        summary: 'MakeHuman realistic body assets are not installed yet. Install them to build realistic avatars locally.',
        canInstall: true,
        installLabel: 'Install MakeHuman assets',
      };
    case 'mpfb2-assets-missing':
      return {
        summary: 'MakeHuman base character assets are missing. Reinstall the asset pack to finish setup.',
        canInstall: true,
        installLabel: 'Install MakeHuman assets',
      };
    case 'mpfb2-import-failed':
      return {
        summary: 'MakeHuman failed to start in the 3D runtime. Reinstall the assets or inspect technical details below.',
        canInstall: true,
        installLabel: 'Reinstall MakeHuman assets',
      };
    case 'host-control-required':
      return {
        summary: 'Host control is required to check or install MakeHuman assets.',
        canInstall: false,
        installLabel: null,
      };
    default:
      return {
        summary: 'MakeHuman realistic body support needs setup before use.',
        canInstall: true,
        installLabel: 'Install MakeHuman assets',
      };
  }
}

function describeFallbackNotice(build) {
  if (!build?.fallbackFrom) return null;
  if (build.fallbackFrom === 'mhr') {
    return 'Realistic body assets are not downloaded yet, so this avatar is using the stylized model.';
  }
  if (build.fallbackFrom === 'mpfb2' || build.fallbackFrom === 'makehuman') {
    return 'MakeHuman realistic body assets are not ready yet, so this avatar is using the stylized model.';
  }
  return 'Using the stylized model because the realistic engine is unavailable.';
}

const SKIN_SWATCHES = ['#f1d5c2', '#e6be9f', '#d8a98a', '#be8b62', '#9b6745', '#6b442d', '#4a2c1c'];
const HAIR_SWATCHES = ['#1c1d21', '#3b2820', '#7a3320', '#d9b566', '#cfd4dc', '#2b6cb0', '#9e2626'];

const SECTIONS = [
  { id: 'body', label: 'Body' },
  { id: 'face', label: 'Face' },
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
  const id = useId();
  const display = unit ? `${value}${unit}` : `${min < 0 && value > 0 ? '+' : ''}${Math.round(value * 100)}%`;
  return (
    <label htmlFor={id} className="block min-w-0 space-y-1">
      <div className="flex items-center justify-between gap-1 text-xs text-port-text">
        <span>{label}</span>
        <span className="shrink-0 font-mono text-port-text-muted">{display}</span>
      </div>
      <input
        id={id}
        type="range"
        aria-label={label}
        aria-valuetext={display}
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

const FIT_LABELS = {
  jawWidth: 'Jaw width', neckWidth: 'Neck width', hairVolume: 'Hair volume', hairLength: 'Hair length',
  collarHeight: 'Collar height', lapelWidth: 'Lapel width', weave: 'Fabric weave',
};

function PortraitFit({ fitKeys, fit = {}, onChange }) {
  const controls = PORTRAIT_FIT_KEYS.filter(key => fitKeys.includes(key));
  return (
    <section className="space-y-2 border-t border-port-border pt-2" aria-label="Portrait fit">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Portrait fit</h3>
        <button type="button" className="port-btn port-btn-ghost text-xs" disabled={!controls.some(key => fit[key])}
          onClick={() => onChange({})}>Reset fit</button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-x-4 gap-y-2">
        {controls.map(key => (
          <SliderField key={key} label={FIT_LABELS[key]} min={-1} step={0.01} value={fit[key] ?? 0}
            onChange={amount => onChange({ ...fit, [key]: amount })} />
        ))}
      </div>
      <p className="text-xs text-port-text-muted">Zero keeps the imported fit. Save to apply your changes to linked calls.</p>
    </section>
  );
}

function PortraitSettings({ value, onChange }) {
  const look = normalizePortraitLook(value);
  // Keep an explicit fit reset until Save. Normalization omits neutral controls.
  const update = patch => onChange({ ...value, ...look, ...patch });
  return (
    <section className="space-y-2.5 border-y border-port-border py-3" aria-label="Portrait settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={look.studio} className="size-4 accent-port-accent"
            onChange={event => update({ studio: event.target.checked })} />
          Studio portrait
        </label>
        <button type="button" className="port-btn port-btn-ghost text-xs"
          onClick={() => update(normalizePortraitLook())}>Reset look</button>
      </div>
      {look.studio && (
        <>
          <label className="flex items-center justify-between gap-2 text-xs">
            Iris color
            <select className="min-h-9 rounded-lg border border-port-border bg-port-bg px-3 text-port-text"
              value={look.iris} onChange={event => update({ iris: event.target.value })}>
              {PORTRAIT_IRIS_OPTIONS.map(iris => (
                <option key={iris} value={iris}>{iris[0].toUpperCase() + iris.slice(1)}</option>
              ))}
            </select>
          </label>
          <SliderField label="Brow density" value={look.brows} onChange={brows => update({ brows })} />
          <SliderField label="Skin matte" value={look.finish} onChange={finish => update({ finish })} />
          <SliderField label="Studio lighting" value={look.light} onChange={light => update({ light })} />
        </>
      )}
      <p className="text-xs text-port-text-muted">
        {look.studio ? 'Save to update calls linked to this avatar. The original GLB stays unchanged.' : 'Showing the original materials under standard lighting.'}
      </p>
    </section>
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
            className={`size-6 pointer-coarse:size-11 rounded-full border ${value?.toLowerCase() === hex ? 'border-port-text ring-2 ring-port-accent' : 'border-port-border'}`}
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
  const cast = useSocketResource(loadCast, { events: CAST_EVENTS });
  const [selectedId, setSelectedId] = useState(null);
  const [studio, setStudio] = useState(null);
  const [draftSpec, setDraftSpec] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [backend, setBackend] = useState('auto');
  const [mpfb2Status, setMpfb2Status] = useState(null);
  const [mpfb2Retry, setMpfb2Retry] = useState(0);
  const { avatarId: routeId } = useParams();
  const navigate = useNavigate();
  const mounted = useMounted();
  const location = useLocation();
  const { search } = location;
  const latestLocation = useRef(location);
  useLayoutEffect(() => { latestLocation.current = location; }, [location]);
  const channel = Number(new URLSearchParams(search).get('channel'));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [reload, setReload] = useState(0);
  const { data: library } = useAvatarLibrary(confirmDelete);
  const sectionPrefix = useId();
  const [activeSection, setActiveSection] = useState('body');
  const [instructions, setInstructions] = useState('');
  const [lastFeedback, setLastFeedback] = useState('');
  const [operation, setOperation] = useState(null);
  const opAbortRef = useRef(null);
  const opRunIdRef = useRef(0);
  const isMutating = operation?.status === 'running';
  const [loading, setLoading] = useState(true);
  const [showMetaHumanImport, setShowMetaHumanImport] = useState(false);
  const upload = useRef(null);
  const [mhFile, setMhFile] = useState(null);
  const [mhSourcePath, setMhSourcePath] = useState('');
  const [mhName, setMhName] = useState('');
  const [mhCastId, setMhCastId] = useState('');
  const [mhError, setMhError] = useState('');
  const draft = useDraftExit(dirty || Boolean(instructions.trim()));
  const openAvatar = (id, replace = false) => {
    if (mounted.current && latestLocation.current === location) {
      navigate(`/3d/avatars${id ? `/${encodeURIComponent(id)}` : ''}${search}`, { replace });
    }
  };

  const selectedAvatar = avatars.find((a) => a.id === selectedId) || null;
  const isMetaHuman = selectedAvatar?.build?.backend === 'metahuman';

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    const load = async () => {
      const [presetsRes, listRes] = await Promise.all([
        getHumanoidAvatarPresets({ silent: true }),
        listHumanoidAvatars({}, { silent: true }),
      ]);
      if (!active) return;
      if (!Array.isArray(listRes?.avatars) || !Array.isArray(presetsRes?.presets) || !presetsRes.defaultSpec
        || listRes.avatars.some(a => !isHumanoidAvatarId(a?.id) || !a?.build?.backend || !a?.spec?.name
          || typeof a.modelUrl !== 'string' || !a.modelUrl.trim())
        || presetsRes.presets.some(p => !p?.spec || !p.id || !p.label)) {
        throw new Error('Invalid avatar library response');
      }
      setPresetsData(presetsRes);
      setAvatars(listRes.avatars);
    };
    void load().catch(err => {
      if (active) setLoadError(err);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [reload]);

  useEffect(() => {
    if (backend !== 'mpfb2' && backend !== 'makehuman') return;
    let cancelled = false;
    setMpfb2Status(undefined);
    getMpfb2Status({ silent: true, hostControlOptional: true })
      .then((res) => { if (!cancelled) setMpfb2Status(typeof res?.ready === 'boolean' ? res : null); })
      .catch((err) => {
        if (!cancelled) {
          setMpfb2Status(err?.code === 'HOST_CONTROL_FORBIDDEN' ? { ready: false, reason: 'host-control-required' } : null);
        }
      });
    return () => { cancelled = true; };
  }, [backend, mpfb2Retry]);

  useEffect(() => () => {
    opAbortRef.current?.controller.abort();
    opAbortRef.current = null;
  }, []);

  const handleCancelOperation = useCallback(() => {
    const active = opAbortRef.current;
    if (!active) return;
    opAbortRef.current = null;
    opRunIdRef.current += 1;
    active.controller.abort();
    setOperation(null);
    if (active.type === 'install-mpfb2') {
      setMpfb2Retry((n) => n + 1);
    }
  }, []);

  const handleDismissOperation = useCallback(() => {
    setOperation((prev) => (prev?.status === 'failed' ? null : prev));
  }, []);

  const runOperation = async ({ type, stage, execute, fallbackError, onError, retry }) => {
    if (opAbortRef.current) return false;
    const controller = new AbortController();
    const runId = ++opRunIdRef.current;
    opAbortRef.current = { controller, type };
    setOperation({ type, status: 'running', stage, controller });
    try {
      const result = await execute({
        signal: controller.signal,
        setStage: (nextStage) => {
          if (runId !== opRunIdRef.current || controller.signal.aborted) return;
          setOperation((prev) => (prev?.status === 'running' ? { ...prev, stage: nextStage } : prev));
        },
        isCurrent: () => runId === opRunIdRef.current && !controller.signal.aborted,
      });
      if (runId === opRunIdRef.current && !controller.signal.aborted) {
        opAbortRef.current = null;
        setOperation(null);
      }
      return result;
    } catch (err) {
      const aborted = controller.signal.aborted || err?.name === 'AbortError';
      if (runId === opRunIdRef.current) {
        opAbortRef.current = null;
        if (aborted) {
          setOperation(null);
          return false;
        }
        const message = err?.message || fallbackError || 'Operation failed';
        setOperation({ type, status: 'failed', stage, error: message, retry });
        if (onError) onError(message, err);
        toast.error(message);
      }
      return false;
    }
  };

  const handleInstallMpfb2 = () => runOperation({
    type: 'install-mpfb2',
    stage: 'Installing MakeHuman assets…',
    fallbackError: 'Failed to install MakeHuman assets',
    retry: () => { void handleInstallMpfb2(); },
    execute: async ({ signal, isCurrent }) => {
      const res = await installMpfb2({ includeStarterPacks: true }, { silent: true, signal });
      if (!isCurrent()) return;
      if (res?.status) setMpfb2Status(res.status);
      toast.success('MakeHuman assets installed');
    },
  });

  // Mirrors draftSpec synchronously so a request that finishes later can see
  // edits made while it was in flight.
  const draftRef = useRef(null);
  // Which avatar the draft belongs to, readable from a late response.
  const selectedIdRef = useRef(null);
  const replaceDraft = useCallback((spec) => {
    draftRef.current = spec;
    setDraftSpec(spec);
  }, []);

  const selectAvatar = useCallback((avatar) => {
    selectedIdRef.current = avatar?.id ?? null;
    setSelectedId(avatar?.id ?? null);
    replaceDraft(avatar?.spec ?? null);
    setInstructions('');
    setConfirmDelete(false);
    setBackend(backendOfAvatar(avatar));
    setDirty(false);
    setLastFeedback('');
    setOperation((prev) => (prev?.status === 'failed' ? null : prev));
  }, [replaceDraft]);

  // Keep the library's recency order. A direct link always wins, including stale links.
  const routeAvatar = routeId
    ? avatars.find(a => a.id === routeId)
    : avatars.find(a => a.build.backend === 'metahuman' && isHumanoidVoiceReady(a.build)) ?? avatars[0];
  useLayoutEffect(() => {
    // A saved response for this ID is settled against the latest draft below.
    if ((routeAvatar?.id ?? null) !== selectedIdRef.current) selectAvatar(routeAvatar);
  }, [routeAvatar, selectAvatar]);

  // A new Cast target is committed by Attach. Clearing a link uses Save.
  const patchDraft = (section, key, value, { needsSave = true } = {}) => {
    const prev = draftRef.current;
    if (!prev) return;
    replaceDraft(section ? { ...prev, [section]: { ...prev[section], [key]: value } } : { ...prev, [key]: value });
    if (needsSave) setDirty(true);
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

  const handleSaveBuild = async ({ downloadMhr = false, rebuild = false } = {}) => {
    if (!selectedId) return;
    const avatarId = selectedId;
    const specToSave = draftRef.current;
    const previousModelUrl = selectedAvatar?.modelUrl;
    const options = downloadMhr ? { backend: 'mhr', allowDownload: true } : { backend };
    const payload = rebuild ? { rebuild: true } : { spec: specToSave, ...options };
    const stage = downloadMhr
      ? 'Downloading realistic body assets and rebuilding 3D model…'
      : rebuild
        ? 'Rebuilding 3D model: updating face controls…'
        : isMetaHuman
          ? 'Saving avatar details…'
          : 'Building 3D model: applying appearance updates';
    await runOperation({
      type: downloadMhr ? 'download-mhr' : rebuild ? 'rebuild' : 'save',
      stage,
      fallbackError: 'Failed to rebuild avatar',
      retry: () => { void handleSaveBuild({ downloadMhr, rebuild }); },
      execute: async ({ signal, isCurrent }) => {
        const res = await updateHumanoidAvatar(avatarId, payload, { silent: true, signal });
        if (!isCurrent()) return;
        setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
        settleDraft(avatarId, specToSave, res.avatar.spec);
        if (selectedIdRef.current === avatarId) setBackend(backendOfAvatar(res.avatar));
        toast.success(res.avatar.modelUrl === previousModelUrl ? 'Saved avatar details' : 'Rebuilt 3D model');
      },
    });
  };

  const handleCreateNew = async (presetSpec = null, provider = isMetaHuman ? 'auto' : backend) => {
    await runOperation({
      type: 'create',
      stage: 'Building 3D model: generating new avatar…',
      fallbackError: 'Failed to create avatar',
      retry: () => { void handleCreateNew(presetSpec, provider); },
      execute: async ({ signal, isCurrent }) => {
        const res = await createHumanoidAvatar({ spec: presetSpec || presetsData.defaultSpec, backend: provider }, { silent: true, signal });
        if (!isCurrent()) return;
        setAvatars((prev) => [res.avatar, ...prev]);
        openAvatar(res.avatar.id);
        setShowMetaHumanImport(false);
        toast.success(`Created ${res.avatar.spec.name}`);
      },
    });
  };

  const handleImportMetaHuman = async () => {
    setMhError('');
    const trimmedPath = mhSourcePath.trim();
    if (!mhFile && !trimmedPath) {
      setMhError('Select a .glb or .fbx file, or enter a local file path.');
      return;
    }
    if (mhFile) {
      const maxUploadBytes = presetsData?.limits?.maxBase64UploadBytes || DEFAULT_MAX_UPLOAD_BYTES;
      if (mhFile.size > maxUploadBytes) {
        const maxMiB = Math.floor(maxUploadBytes / (1024 * 1024));
        setMhError(`File exceeds the ${maxMiB} MiB browser upload limit. Use the local file path option below for larger exports.`);
        return;
      }
    }
    await runOperation({
      type: 'import',
      stage: 'Importing MetaHuman model…',
      fallbackError: 'Failed to import MetaHuman',
      onError: (msg) => setMhError(msg),
      retry: () => { void handleImportMetaHuman(); },
      execute: async ({ signal, isCurrent }) => {
        const payload = {
          ...(mhName.trim() ? { name: mhName.trim() } : {}),
          ...(mhCastId ? { castIngredientId: mhCastId } : {}),
        };
        if (mhFile) {
          payload.filename = mhFile.name;
          payload.dataBase64 = await readFileAsBase64(mhFile);
          if (!isCurrent()) return;
        } else {
          payload.sourcePath = trimmedPath;
        }
        const res = await importMetaHumanAvatar(payload, { silent: true, signal });
        if (!isCurrent()) return;
        setAvatars((prev) => [res.avatar, ...prev]);
        openAvatar(res.avatar.id);
        setShowMetaHumanImport(false);
        setMhFile(null);
        setMhSourcePath('');
        setMhName('');
        setMhCastId('');
        toast.success(`Imported MetaHuman "${res.avatar.spec.name}"`);
      },
    });
  };

  const handleApplyPreset = (preset) => draft.leave(() => {
    if (!selectedId || isMetaHuman) {
      void handleCreateNew(preset.spec);
      return;
    }
    replaceDraft({ ...preset.spec, castIngredientId: draftSpec?.castIngredientId || null });
    setInstructions('');
    setLastFeedback('');
    setDirty(true);
  });

  const runInstruct = async (prompt) => {
    if (!prompt || !selectedId) return;
    const avatarId = selectedId;
    const submitted = draftRef.current;
    await runOperation({
      type: 'instruct',
      stage: 'Building 3D model: applying described changes…',
      fallbackError: 'Failed to apply instructions',
      retry: () => { void runInstruct(prompt); },
      execute: async ({ signal, isCurrent }) => {
        // Send the current draft with the instruction so unsaved slider or color
        // edits are kept and the instruction is applied on top of them.
        const res = await instructHumanoidAvatar(avatarId, { spec: submitted, instructions: prompt, backend }, { silent: true, signal });
        if (!isCurrent()) return;
        setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
        settleDraft(avatarId, submitted, res.avatar.spec);
        if (selectedIdRef.current === avatarId) {
          setLastFeedback(res.instructionResult?.summary || 'Updated avatar from instructions.');
          setInstructions('');
        }
      },
    });
  };

  const handleInstruct = async (e) => {
    e.preventDefault();
    const prompt = instructions.trim();
    if (!prompt || !selectedId) return;
    await runInstruct(prompt);
  };

  const handleAttachToCast = async () => {
    if (!selectedId || !draftSpec?.castIngredientId) return;
    const avatarId = selectedId;
    const submitted = draftRef.current;
    const needsSave = dirty;
    await runOperation({
      type: 'attach',
      stage: needsSave ? 'Building 3D model before attaching to Cast…' : 'Attaching 3D model to Cast…',
      fallbackError: 'Failed to attach avatar to Cast',
      retry: () => { void handleAttachToCast(); },
      execute: async ({ signal, setStage, isCurrent }) => {
        // Attach uploads the saved GLB. Unsaved edits are saved and rebuilt first,
        // so the Cast entry gets what the preview shows and the draft is kept.
        if (needsSave) {
          const saved = await updateHumanoidAvatar(avatarId, { spec: submitted, backend }, { silent: true, signal });
          if (!isCurrent()) return;
          setAvatars((prev) => prev.map((a) => (a.id === saved.avatar.id ? saved.avatar : a)));
          settleDraft(avatarId, submitted, saved.avatar.spec);
          setStage('Attaching 3D model to Cast…');
        }
        const res = await attachHumanoidAvatarToCast(avatarId, { castIngredientId: submitted.castIngredientId }, { silent: true, signal });
        if (!isCurrent()) return;
        setAvatars((prev) => prev.map((a) => (a.id === res.avatar.id ? res.avatar : a)));
        settleDraft(avatarId, submitted, res.avatar.spec);
        toast.success('Attached rigged avatar GLB to Cast catalog entry');
      },
    });
  };

  const handleDelete = async () => {
    if (!selectedId) return;
    const avatarId = selectedId;
    await runOperation({
      type: 'delete',
      stage: 'Deleting avatar…',
      fallbackError: 'Failed to delete avatar',
      retry: () => { void handleDelete(); },
      execute: async ({ signal, isCurrent }) => {
        await deleteHumanoidAvatar(avatarId, { silent: true, signal });
        if (!isCurrent()) return;
        const remaining = avatars.filter((a) => a.id !== avatarId);
        setAvatars(remaining);
        setConfirmDelete(false);
        if (selectedIdRef.current === avatarId) {
          selectAvatar(null);
          openAvatar(null, true);
        }
        toast.success('Deleted avatar');
      },
    });
  };

  if (loading) {
    return <PageSkeleton label="Loading humanoid avatars" />;
  }

  if (loadError) {
    return <ListLoadError className="m-4" what="humanoid avatars" error={loadError} onRetry={() => setReload(n => n + 1)} />;
  }

  const options = presetsData.options || {};
  const showStarter = !avatars.length && !showMetaHumanImport && presetsData.presets.length > 0;
  const linkedChannels = library?.channels.flatMap((entry, index) => entry.rig?.humanoidAvatarId === selectedId ? [`CH${index + 1}`] : []);
  const mpfb2Guidance = describeMpfb2Guidance(mpfb2Status);
  const fallbackNotice = describeFallbackNotice(selectedAvatar?.build);
  const selectedMappedMorphs = selectedAvatar?.build?.mappedMorphs
    ? Object.keys(selectedAvatar.build.mappedMorphs).length
    : selectedAvatar?.build?.morphCount;

  return (
    <div className="@container/editor flex h-full min-w-0 flex-col gap-3 overflow-hidden p-3" data-testid="humanoid-avatar-editor">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="sr-only items-center gap-2 text-sm font-semibold text-port-text @min-[35rem]/editor:not-sr-only @min-[35rem]/editor:flex">
          <User size={16} className="text-port-accent" /> Humanoid Avatars
        </h2>
        {avatars.length > 0 && (
          <select aria-label="Select avatar" disabled={isMutating} value={selectedId || ''}
            onChange={e => openAvatar(e.target.value)}
            className="min-h-10 min-w-0 grow basis-52 rounded-lg border border-port-border bg-port-card px-3 text-sm text-port-text">
            {!selectedId && <option value="">Choose an avatar</option>}
            {avatars.map(a => (
              <option key={a.id} value={a.id}>{a.spec.name} ({avatarKind(a)})</option>
            ))}
          </select>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" disabled={isMutating} aria-expanded={showMetaHumanImport} data-testid="toggle-metahuman-import"
            onClick={() => { setShowMetaHumanImport(v => !v); setMhError(''); setMhFile(null); }}
            className="port-btn port-btn-secondary text-xs"><Upload size={14} /> Import MetaHuman</button>
          <button type="button" disabled={isMutating} aria-label="Generate avatar" title="Generate avatar"
            onClick={() => draft.leave(() => { void handleCreateNew(); })}
            className="port-btn port-btn-secondary min-w-11 text-xs @max-[22rem]/editor:min-h-11">
            <Plus size={14} />
            <span className="hidden @min-[22rem]/editor:inline">Generate<span className="hidden @min-[30rem]/editor:inline"> avatar</span></span>
          </button>
          {selectedId && (
            <button type="button" onClick={() => setConfirmDelete(true)} disabled={isMutating} aria-label="Delete avatar"
              className="port-btn port-btn-ghost min-h-11 min-w-11 text-port-text-muted hover:text-port-error"><Trash2 size={15} /></button>
          )}
        </div>
      </div>
      {!avatars.length && !showMetaHumanImport && (
        <p className="text-xs text-port-text-muted">
          For a realistic call portrait, import a MetaHuman GLB or FBX with facial expressions into this library.
        </p>
      )}
      {!selectedAvatar?.modelUrl && (
        <HumanoidBuildStatusBanner operation={operation} onCancel={handleCancelOperation} onDismiss={handleDismissOperation} />
      )}
      <UnsavedChangesConfirm guard={draft.exit} question="Discard your unsaved avatar edits?"
        label="Discard avatar edits" onDiscard={() => { selectAvatar(selectedAvatar); draft.discard(); }} />
      {confirmDelete && selectedAvatar && (
        <InlineConfirmRow question={`Delete ${selectedAvatar.spec.name} and its 3D model?`}
          description={linkedChannels?.length ? `${linkedChannels.join(', ')} will use the still portrait until you choose another model.` : undefined}
          confirmDisabled={isMutating} onConfirm={handleDelete} onCancel={() => setConfirmDelete(false)} />
      )}
      {routeId && !routeAvatar && (
        <p role="status" className="text-sm text-port-warning">
          This avatar is no longer available. <Link to={`/3d/avatars${search}`} className="underline">Show the library</Link>
        </p>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto @min-[50rem]/editor:grid @min-[50rem]/editor:grid-cols-[minmax(21rem,24rem)_minmax(0,1fr)] @min-[50rem]/editor:grid-rows-[minmax(0,1fr)] @min-[50rem]/editor:overflow-hidden">
        {showStarter && (
          <HumanoidStarter presets={presetsData.presets} busy={isMutating} onCreate={spec => handleCreateNew(spec, 'procedural')} />
        )}
        {selectedAvatar?.modelUrl && (
          <HumanoidPreview key={`${selectedId}:${channel}`} avatar={selectedAvatar} draftSpec={draftSpec}
            busy={isMutating} operation={operation}
            onCancelOperation={handleCancelOperation} onDismissOperation={handleDismissOperation}
            dirty={dirty} backend={backend} initialChannel={channel}
            studio={studio} onStudioChange={setStudio}
            onSave={() => handleSaveBuild()} onRevert={() => selectAvatar(selectedAvatar)} />
        )}
        <aside hidden={showStarter} className={`min-w-0 shrink-0 @min-[50rem]/editor:overflow-y-auto @min-[50rem]/editor:pr-1 ${showMetaHumanImport ? 'order-first' : ''}`}>
          <fieldset disabled={isMutating} className="flex min-w-0 flex-col gap-3">
            {selectedId && presetsData.presets.length > 0 && !showMetaHumanImport && (
              <details className="rounded-lg border border-port-border bg-port-card p-3">
                <summary className="cursor-pointer text-sm font-medium text-port-text">
                  {isMetaHuman ? 'Generate a separate avatar from a preset' : 'Try a starter preset'}
                </summary>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {presetsData.presets.map(preset => (
                    <button key={preset.id} type="button" onClick={() => handleApplyPreset(preset)}
                      title={preset.description} className="port-btn port-btn-secondary text-xs">
                      {preset.label}
                    </button>
                  ))}
                </div>
              </details>
            )}

            {cast.error && (
              <ListLoadError what="Cast entries" error={cast.error} onRetry={cast.refetch} />
            )}

            {/* MetaHuman Import panel */}
            {showMetaHumanImport && (
              <form
                onSubmit={event => { event.preventDefault(); draft.leave(() => { void handleImportMetaHuman(); }); }}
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
                    onClick={() => { setShowMetaHumanImport(false); setMhFile(null); }}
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
                    type="file" ref={upload}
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
                      if (e.target.value.trim()) {
                        setMhFile(null);
                        if (upload.current) upload.current.value = '';
                      }
                    }}
                    placeholder="/exports/MetaHumans/character.glb"
                    className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text placeholder:text-port-text-muted"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] text-port-text-muted">Avatar name</span>
                    <input
                      type="text"
                      aria-label="MetaHuman avatar name" maxLength={120}
                      value={mhName}
                      onChange={(e) => setMhName(e.target.value)}
                      placeholder="Optional display name"
                      className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text placeholder:text-port-text-muted"
                    />
                  </label>
                  <div className="min-w-0 space-y-1">
                    <span className="text-[11px] text-port-text-muted">Link to Cast</span>
                    <CastSelector cast={cast} value={mhCastId} onChange={setMhCastId} />
                  </div>
                </div>

                {mhError && (
                  <p id="metahuman-import-error" className="text-[11px] text-port-error" role="alert">{mhError}</p>
                )}

                <button
                  type="submit"
                  disabled={isMutating || (!mhFile && !mhSourcePath.trim())}
                  className="port-btn port-btn-primary w-full justify-center text-xs py-1.5"
                >
                  <Upload size={13} />
                  {operation?.status === 'running' && operation.type === 'import' ? 'Importing MetaHuman…' : 'Import MetaHuman'}
                </button>

                <p className="text-[10px] text-port-text-muted leading-snug" data-testid="metahuman-license-note">
                  {presetsData?.metahumanLicenseNotice || METAHUMAN_LICENSE_NOTICE}
                </p>
              </form>
            )}

            {/* Instruct Agent box (procedural avatars only) */}
            {draftSpec && selectedAvatar && !isMetaHuman && (
              <form onSubmit={handleInstruct} className="bg-port-card border border-port-border rounded-lg p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-port-text">
                  <Sparkles size={14} className="text-port-accent" />
                  <span>Describe changes</span>
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    aria-label="Instruct agent to customize avatar"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    maxLength={1000}
                    placeholder="Tall woman in her 40s, silver hair"
                    className="min-w-0 flex-1 bg-port-bg border border-port-border rounded px-2.5 py-1.5 text-xs text-port-text placeholder:text-port-text-muted"
                  />
                  <button
                    type="submit"
                    disabled={isMutating || !instructions.trim()}
                    className="port-btn port-btn-secondary text-xs px-3 py-1.5 shrink-0"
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
              <div className="order-last bg-port-card border border-port-border rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-port-text">
                  <span className="flex items-center gap-1.5">
                    <Link2 size={14} className="text-port-accent" />
                    Cast Catalog Link
                  </span>
                  {selectedAvatar?.castMediaKey && selectedAvatar.spec.castIngredientId === draftSpec.castIngredientId && !dirty && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-port-success">
                      <Check size={11} /> Attached
                    </span>
                  )}
                </div>
                <CastSelector cast={cast} value={draftSpec.castIngredientId} onAttach={handleAttachToCast}
                  onChange={value => patchDraft(null, 'castIngredientId', value || null, { needsSave: !value })} />
                {isMetaHuman && selectedAvatar?.castMediaKey && selectedAvatar.spec.castIngredientId === draftSpec.castIngredientId && !dirty && (
                  <Link to={`/casting/${encodeURIComponent(draftSpec.castIngredientId)}/3d`} className="block text-xs text-port-accent-text underline">
                    Refine this model on the Cast 3D tab
                  </Link>
                )}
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
                      value={draftSpec.name} maxLength={120}
                      onChange={(e) => patchDraft(null, 'name', e.target.value)}
                      className="min-w-0 flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
                    />
                    <button
                      type="button"
                      disabled={isMutating || !dirty}
                      onClick={() => handleSaveBuild()}
                      className="port-btn port-btn-secondary text-xs px-2.5 py-1 shrink-0"
                    >
                      Save
                    </button>
                  </div>
                </div>

                {studio?.src === selectedAvatar.modelUrl && Boolean(studio.fitKeys?.length) && (
                  <PortraitFit fitKeys={studio.fitKeys} fit={draftSpec.portraitLook?.fit}
                    onChange={fit => patchDraft('portraitLook', 'fit', fit)} />
                )}

                {studio?.src === selectedAvatar.modelUrl && studio.camera && (
                  <PortraitSettings value={draftSpec.portraitLook} onChange={look => patchDraft(null, 'portraitLook', look)} />
                )}

                {selectedAvatar.build.warnings?.length > 0 && (
                  <ul className="text-[11px] text-port-warning space-y-0.5 list-disc list-inside">
                    {selectedAvatar.build.warnings.map((w) => <li key={w}>{w}</li>)}
                  </ul>
                )}

                <details className="group border-t border-port-border pt-2.5" data-testid="metahuman-engine-diagnostics">
                  <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-port-text-muted hover:text-port-text">
                    <span>Engine &amp; diagnostics</span>
                    <ChevronRight size={14} aria-hidden="true" className="transition-transform group-open:rotate-90" />
                  </summary>
                  <div className="mt-2.5 space-y-2">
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
                        {isHumanoidVoiceReady(selectedAvatar.build) ? (
                          <span className="inline-flex items-center gap-1 text-port-success">
                            <Check size={11} /> Voice lip sync &amp; visemes wired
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
                        <div className="break-words text-port-text-muted">
                          Source: {selectedAvatar.build.sourceFilename} ({String(selectedAvatar.build.sourceFormat || 'glb').toUpperCase()})
                        </div>
                      )}
                    </div>

                    <p className="text-[10px] text-port-text-muted leading-snug" data-testid="metahuman-license-note">
                      {selectedAvatar.build.licenseNotice || METAHUMAN_LICENSE_NOTICE}
                    </p>
                  </div>
                </details>
              </div>
            )}

            {/* Parametric Sliders */}
            {draftSpec && selectedAvatar && !isMetaHuman && (
              <div className="bg-port-card border border-port-border rounded-lg p-3 space-y-3">
                <div className="grid gap-2">
                  <label className="block space-y-1">
                    <span className="text-[11px] text-port-text-muted">Name</span>
                    <input
                      type="text"
                      value={draftSpec.name} maxLength={120}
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
                          aria-pressed={draftSpec.style === st}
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

                {fallbackNotice && (
                  <div className="space-y-2 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs text-port-warning"
                    data-testid="backend-fallback-notice">
                    <p>{fallbackNotice}</p>
                    {selectedAvatar.build.fallbackFrom === 'mhr' && (backend === 'auto' || backend === 'mhr') && (
                      <button type="button" disabled={isMutating} onClick={() => handleSaveBuild({ downloadMhr: true })} className="port-btn port-btn-secondary text-xs">
                        Download realistic assets &amp; rebuild
                      </button>
                    )}
                  </div>
                )}

                {selectedAvatar.build.backend === 'procedural' && !dirty && !isHumanoidVoiceReady(selectedAvatar.build) && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
                    <button type="button" className="port-btn port-btn-secondary text-xs"
                      onClick={() => handleSaveBuild({ rebuild: true })}>Rebuild saved face</button>
                    <span className="min-w-0 flex-1 basis-36">Update an older model with moving lips and eyelids.</span>
                  </div>
                )}

                <TabPills controlsIdPrefix={sectionPrefix} tabs={SECTIONS} activeTab={activeSection} onChange={setActiveSection} size="xs" stretch ariaLabel="Appearance" />

                <TabPanel prefix={sectionPrefix} tabId={activeSection}>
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
                </TabPanel>

                <details className="group border-t border-port-border pt-2.5" data-testid="engine-diagnostics-disclosure">
                  <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-port-text-muted hover:text-port-text">
                    <span>Engine &amp; diagnostics</span>
                    <ChevronRight size={14} aria-hidden="true" className="transition-transform group-open:rotate-90" />
                  </summary>
                  <div className="mt-2.5 space-y-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-port-text-muted">Body backend</span>
                      <select
                        aria-label="Body backend"
                        value={backend === 'makehuman' ? 'mpfb2' : backend}
                        onChange={(e) => {
                          setBackend(e.target.value);
                          setDirty(true);
                        }}
                        className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
                      >
                        <option value="auto">Auto (MHR realistic · Procedural stylized)</option>
                        <option value="mhr">Meta MHR v1.2.2 (Realistic)</option>
                        <option value="mpfb2">MakeHuman / MPFB2 (Blender CC0)</option>
                        <option value="procedural">Procedural (stylized · MIT)</option>
                      </select>
                    </label>

                    {(backend === 'mpfb2' || backend === 'makehuman') && mpfb2Status === null && (
                      <ListLoadError what="MakeHuman status" onRetry={() => setMpfb2Retry(n => n + 1)} />
                    )}
                    {(backend === 'mpfb2' || backend === 'makehuman') && mpfb2Status && mpfb2Guidance && (
                      <div className="text-[11px] bg-port-bg/60 border border-port-border rounded p-2 space-y-1.5" data-testid="mpfb2-status-banner">
                        {mpfb2Status.ready ? (
                          <div className="flex items-center gap-1.5 text-port-success">
                            <Check size={12} />
                            <span>{mpfb2Guidance.summary}</span>
                          </div>
                        ) : (
                          <>
                            <div className="flex items-start gap-1.5 text-port-warning">
                              <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                              <span>{mpfb2Guidance.summary}</span>
                            </div>
                            {mpfb2Guidance.canInstall && (
                              <button
                                type="button"
                                disabled={isMutating}
                                onClick={handleInstallMpfb2}
                                className="port-btn port-btn-secondary text-[11px] px-2 py-1"
                              >
                                {operation?.status === 'running' && operation.type === 'install-mpfb2'
                                  ? 'Installing MakeHuman assets…'
                                  : mpfb2Guidance.installLabel}
                              </button>
                            )}
                          </>
                        )}
                        {mpfb2Status.detail && (
                          <details className="border-t border-port-border/60 pt-1.5" data-testid="mpfb2-technical-details">
                            <summary className="cursor-pointer text-[11px] text-port-text-muted hover:text-port-text">
                              Technical details
                            </summary>
                            <p className="mt-1 break-words font-mono text-[10px] text-port-text-muted">{mpfb2Status.detail}</p>
                          </details>
                        )}
                      </div>
                    )}

                    {selectedAvatar.build.fallbackFrom && (
                      <p className="font-mono text-[10px] text-port-text-muted" data-testid="fallback-technical-details">
                        Fallback: {selectedAvatar.build.fallbackFrom} → {selectedAvatar.build.backend}
                        {selectedAvatar.build.fallbackReason ? ` (${selectedAvatar.build.fallbackReason})` : ''}
                      </p>
                    )}

                    {selectedAvatar.build.castReferenceBuild && (
                      <details className="rounded border border-port-border p-2 text-xs text-port-text-muted">
                        <summary className="cursor-pointer font-medium text-port-text">Cast modeling report</summary>
                        {selectedAvatar.build.castReferenceBuild.refinement && <p className="mt-1">Refinement {selectedAvatar.build.castReferenceBuild.refinement.iteration} · previous model preserved.</p>}
                        <p className="mt-1 whitespace-pre-wrap break-words">{selectedAvatar.build.castReferenceBuild.report}</p>
                        <CastFitEvidence evidence={selectedAvatar.build.castReferenceBuild.fitEvidence} likeness={selectedAvatar.build.castReferenceBuild.likeness}
                          quality={selectedAvatar.build.castReferenceBuild.quality} />
                        <p className="mt-1">
                          {selectedAvatar.build.castReferenceBuild.references?.length ?? 0} reference attachments
                          {' · '}{selectedAvatar.build.castReferenceBuild.maps?.length ?? 0} map candidates
                          {' · '}Generated from an imported MetaHuman
                        </p>
                        {selectedAvatar.build.castReferenceBuild.baseAvatarId && (
                          <Link to={`/3d/avatars/${encodeURIComponent(selectedAvatar.build.castReferenceBuild.baseAvatarId)}`}
                            className="text-port-accent-text underline">{selectedAvatar.build.castReferenceBuild.refinement ? 'Open previous model' : 'Open source base avatar'}</Link>
                        )}
                      </details>
                    )}
                    <div className="space-y-1 rounded border border-port-border bg-port-bg/60 p-2 font-mono text-[11px] text-port-text-muted" data-testid="procedural-rig-telemetry">
                      <div>{selectedAvatar.build.skeleton} · {selectedAvatar.build.boneCount} bones · {selectedMappedMorphs}/19 face controls</div>
                      <div>{selectedAvatar.build.backend} · {selectedAvatar.build.license} · {formatBytes(selectedAvatar.build.byteLength)}</div>
                    </div>
                  </div>
                </details>

              </div>
            )}
          </fieldset>
        </aside>
      </div>
    </div>
  );
}
