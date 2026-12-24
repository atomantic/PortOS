/**
 * Image Gen Settings — backend picker (External SD API / local mflux / Codex
 * CLI) and per-mode configuration.
 * Codex appears as a backend tile only after the user enables it; the toggle
 * lives in the always-visible Codex CLI Imagegen section.
 *
 * This component owns the one `useSettingsForm` every field lives in, the
 * load and the field-by-field save; the sections are three sibling
 * components reading the same form: ImageGenBackendSections (Backend,
 * Defaults), ImageGenProviderSections (External, Local, Codex, Grok, Agy,
 * the hosted providers) and ImageGenServiceSections (Tokens, Test).
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { getImageGenStatus } from '../../services/apiImageVideo.js';
import {
  Save, Image as ImageIcon, Zap, Wrench, Cloud, Cpu,
  Sparkles, Terminal, Clapperboard, CloudCog, Key, SlidersHorizontal, Bot, FlaskConical,
} from '../icons';
import toast from '../ui/Toast';
import TabPills, { tabButtonId } from '../ui/TabPills';
import BrailleSpinner from '../BrailleSpinner';
import PageSkeleton from '../ui/PageSkeleton';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import TechnicalDetails from '../imageGen/TechnicalDetails';
import useDrawerTab from '../../hooks/useDrawerTab';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import { getSettings, patchSettingsSlice, registerTool, updateTool, getToolsList, getCredentialInventory } from '../../services/apiSystem.js';
import {
  isLocalImageConfigured, imageGenReadiness, IMAGE_GEN_MODE, isPlausibleFalEndpointId, higgsfieldImageFamily, googleImageFamily, LOCAL_IMAGEGEN_DEFAULT_MODEL,
  RENDER_TARGET_BACKEND_AUTO, RENDER_TARGET_OPTIONS, normalizeRenderPinValue,
} from '../../lib/imageGenBackends';
import useLocalImageRuntime from '../../hooks/useLocalImageRuntime';
import { resolveCleanersFromConfig } from '../../lib/imageCleaners';
import { resolveDefaultImageMode } from '../../../../server/lib/image/imageGenCapabilities.js';
import ImageGenBackendSections from './ImageGenBackendSections';
import ImageGenProviderSections, { PARALLEL_FALLBACK, clampParallel } from './ImageGenProviderSections';
import ImageGenServiceSections from './ImageGenServiceSections';

const SDAPI_TOOL_ID = 'sdapi';
const CODEX_TOOL_ID = 'codex-imagegen';
const GROK_TOOL_ID = 'grok-imagegen';
const AGY_TOOL_ID = 'agy-imagegen';
const normalizeUrl = (url) => (url || '').trim().replace(/\/+$/, '');

// Sub-navigation for this settings surface. Rendered as internal TabPills
// (pills variant + mobile <select>) rather than a tabbed <Drawer>, so the same
// grouping works whether ImageGenTab is hosted in a plain Drawer (ImageGen /
// VideoGen / StoryboardPanel) or elsewhere — no tabs-within-tabs. The active
// tab deep-links via the `mediaTab` search param (useDrawerTab).
// `probeMode` binds a provider tab to the backend the shared Test Connection
// button should probe. Without it the button always probed the *saved default*
// mode, so testing from the Grok or Agy tab reported the Codex CLI's version
// ("codex — codex-cli 0.145.0") — the answer to a question nobody asked.
// Tabs with no provider of their own (Backend / Tokens / Test) leave
// it undefined and fall back to the saved default backend.
// Exported so a test can assert every IMAGE_GEN_MODE is tagged onto some tab —
// a new backend that forgets its `probeMode` would otherwise silently regress
// to probing the saved default again.
export const MEDIA_TABS = [
  { id: 'backend', label: 'Backend', icon: ImageIcon },
  { id: 'defaults', label: 'Defaults', icon: SlidersHorizontal },
  { id: 'external', label: 'External', icon: Cloud, probeMode: IMAGE_GEN_MODE.EXTERNAL },
  { id: 'local', label: 'Local', icon: Cpu, probeMode: IMAGE_GEN_MODE.LOCAL },
  { id: 'codex', label: 'Codex CLI', icon: Terminal, probeMode: IMAGE_GEN_MODE.CODEX },
  { id: 'grok', label: 'Grok CLI', icon: Zap, probeMode: IMAGE_GEN_MODE.GROK },
  { id: 'agy', label: 'Agy CLI', icon: Bot, probeMode: IMAGE_GEN_MODE.AGY },
  { id: 'runway', label: 'Runway', icon: Sparkles, probeMode: IMAGE_GEN_MODE.RUNWAY },
  { id: 'fal', label: 'fal.ai', icon: Sparkles, probeMode: IMAGE_GEN_MODE.FAL },
  { id: 'higgsfield', label: 'Higgsfield', icon: Clapperboard, probeMode: IMAGE_GEN_MODE.HIGGSFIELD },
  { id: 'google', label: 'Google', icon: CloudCog, probeMode: IMAGE_GEN_MODE.GOOGLE },
  { id: 'gemini', label: 'Gemini Web', icon: Sparkles, probeMode: IMAGE_GEN_MODE.GEMINI },
  // Vivix renders video only, so this tab has no image backend to probe.
  { id: 'vivix', label: 'Vivix', icon: Clapperboard },
  { id: 'tokens', label: 'Tokens', icon: Key },
  { id: 'test', label: 'Test', icon: FlaskConical },
];
const MEDIA_TAB_IDS = MEDIA_TABS.map((t) => t.id);

// Every settings field the drawer edits, in the shape the form holds. Adding a
// field is one entry here plus its load line in `mediaFormFromSettings` and
// its slice in `sliceFieldsOf` — the dirty check and payload are generic.
const EMPTY_MEDIA_FORM = Object.freeze({
  mode: IMAGE_GEN_MODE.EXTERNAL,
  sdapiUrl: '',
  pythonPath: '',
  // Install-wide default local image model (`settings.imageGen.local.modelId`).
  // '' = no pin, which the server resolves to LOCAL_IMAGEGEN_DEFAULT_MODEL.
  localModelId: '',
  // Codex CLI provider config — gated by `codexEnabled` so users without a
  // paid Codex plan that includes image_gen can hide the option entirely.
  // Empty model/effort = the shipped defaults.
  codexEnabled: false,
  codexPath: '',
  codexModel: '',
  codexEffort: '',
  codexParallelLimit: 1,
  // Grok Build CLI provider config — gated like Codex (renders spend the
  // user's Grok quota). Empty aspect ratio = let the caller's size decide.
  grokEnabled: false,
  grokPath: '',
  grokAspectRatio: '',
  grokImageParallelLimit: 1,
  grokVideoParallelLimit: 1,
  agyEnabled: false,
  agyPath: '',
  agyModel: '',
  agyImageParallelLimit: 1,
  runwayEnabled: false,
  runwayModel: 'gen4_image',
  runwayResolution: '720p',
  runwayDeleteAfterDownload: false,
  runwayImageParallelLimit: 1,
  runwayVideoParallelLimit: 1,
  // fal.ai image backend — a metered API, gated by its own toggle like the
  // CLIs. The API key is NOT part of this slice: it is the fal.ai credential
  // the video backend already owns (the Defaults tab's key row).
  falEnabled: false,
  // '' = no pin → FAL_IMAGE_DEFAULT_MODEL server-side.
  falModel: '',
  falDeleteAfterDownload: false,
  falImageParallelLimit: 1,
  falVideoParallelLimit: 1,
  // Higgsfield image backend; its key is the Defaults tab's Higgsfield key row,
  // shared with the Higgsfield video backend.
  higgsfieldEnabled: false,
  // '' = no pin → HIGGSFIELD_IMAGE_DEFAULT_MODEL server-side.
  higgsfieldModel: '',
  higgsfieldDeleteAfterDownload: false,
  higgsfieldImageParallelLimit: 1,
  higgsfieldVideoParallelLimit: 1,
  // Google image backend; its credential is the Defaults tab's Google row,
  // shared with the Google video backend, which also reads project and region.
  googleEnabled: false,
  // '' = no pin → GOOGLE_IMAGE_DEFAULT_MODEL server-side.
  googleModel: '',
  googleProjectId: '',
  googleLocation: '',
  googleImageParallelLimit: 1,
  googleVideoParallelLimit: 1,
  // Gemini Web image backend — drives gemini.google.com in the signed-in PortOS Browser.
  geminiEnabled: false,
  geminiImageParallelLimit: 1,
  geminiVideoParallelLimit: 1,
  vivixVideoParallelLimit: 1,
  // Per-provider cleaner toggles (see CleanersToggles in the provider sections).
  cleanC2PAByMode: { external: true, local: true, codex: true, grok: false, agy: false, fal: false, runway: false, higgsfield: false, google: false, gemini: false },
  denoiseByMode: { external: false, local: false, codex: false, grok: false, agy: false, fal: false, runway: false, higgsfield: false, google: false, gemini: false },
  // Per-surface render defaults (#3231) — `{ [target]: { imageMode, imageModel, videoMode } }`.
  renderDefaults: {},
  // Install-wide video backend pin (`settings.videoGen.mode`, #3231 Phase 4). '' = no pin (local).
  videoGenMode: '',
  localVideoModelId: '',
  videoGenDisplaySleep: false,
});

// The form values a settings GET loads into, plus the server-authoritative
// bounds for the parallel-limit input.
const mediaFormFromSettings = (s) => {
  const ig = s?.imageGen || {};
  const cx = ig.codex || {};
  const gk = ig.grok || {};
  const ay = ig.agy || {};
  const fl = ig.fal || {};
  const hf = ig.higgsfield || {};
  const vx = ig.google || {};
  const gw = ig.gemini || {};
  const vg = (s?.videoGen && typeof s.videoGen === 'object') ? s.videoGen : {};
  const bounds = cx.parallelLimitBounds && Number.isFinite(cx.parallelLimitBounds.max)
    ? cx.parallelLimitBounds
    : PARALLEL_FALLBACK;
  // Per-mode cleaner reads via the shared helper (mirrored from server/lib/image/imageClean.js).
  const cleaners = Object.fromEntries([
    [IMAGE_GEN_MODE.EXTERNAL, ig.external], [IMAGE_GEN_MODE.LOCAL, ig.local], [IMAGE_GEN_MODE.CODEX, cx],
    [IMAGE_GEN_MODE.GROK, gk], [IMAGE_GEN_MODE.AGY, ay], [IMAGE_GEN_MODE.FAL, fl], [IMAGE_GEN_MODE.RUNWAY, ig.runway],
    [IMAGE_GEN_MODE.HIGGSFIELD, hf], [IMAGE_GEN_MODE.GOOGLE, vx], [IMAGE_GEN_MODE.GEMINI, gw],
  ].map(([m, config]) => [m, resolveCleanersFromConfig(config, m)]));
  const values = {
    mode: resolveDefaultImageMode({ imageGen: ig }),
    sdapiUrl: normalizeUrl(ig.external?.sdapiUrl || ig.sdapiUrl),
    pythonPath: ig.local?.pythonPath || '',
    localModelId: ig.local?.modelId || '',
    codexEnabled: cx.enabled === true,
    codexPath: cx.codexPath || '',
    codexModel: cx.model || '',
    codexEffort: cx.effort || '',
    codexParallelLimit: clampParallel(cx.parallelLimit, bounds),
    grokEnabled: gk.enabled === true,
    grokPath: gk.grokPath || '',
    grokAspectRatio: gk.aspectRatio || '',
    grokImageParallelLimit: clampParallel(gk.parallelLimit, gk.parallelLimitBounds || bounds),
    grokVideoParallelLimit: clampParallel(vg.grok?.parallelLimit, vg.grok?.parallelLimitBounds || bounds),
    agyEnabled: ay.enabled === true,
    agyPath: ay.agyPath || '',
    agyModel: ay.model || '',
    agyImageParallelLimit: clampParallel(ay.parallelLimit, ay.parallelLimitBounds || bounds),
    runwayEnabled: ig.runway?.enabled === true,
    runwayModel: ig.runway?.model || 'gen4_image',
    runwayResolution: ig.runway?.resolution || '720p',
    runwayDeleteAfterDownload: ig.runway?.deleteAfterDownload === true,
    runwayImageParallelLimit: clampParallel(ig.runway?.parallelLimit, ig.runway?.parallelLimitBounds || bounds),
    runwayVideoParallelLimit: clampParallel(vg.runway?.parallelLimit, vg.runway?.parallelLimitBounds || bounds),
    falEnabled: fl.enabled === true,
    falModel: fl.model || '',
    falDeleteAfterDownload: fl.deleteAfterDownload === true,
    falImageParallelLimit: clampParallel(fl.parallelLimit, fl.parallelLimitBounds || bounds),
    falVideoParallelLimit: clampParallel(vg.fal?.parallelLimit, vg.fal?.parallelLimitBounds || bounds),
    higgsfieldEnabled: hf.enabled === true,
    higgsfieldModel: hf.model || '',
    higgsfieldDeleteAfterDownload: hf.deleteAfterDownload === true,
    higgsfieldImageParallelLimit: clampParallel(hf.parallelLimit, hf.parallelLimitBounds || bounds),
    higgsfieldVideoParallelLimit: clampParallel(vg.higgsfield?.parallelLimit, vg.higgsfield?.parallelLimitBounds || bounds),
    googleEnabled: vx.enabled === true,
    googleModel: vx.model || '',
    googleProjectId: vg.google?.projectId || '',
    googleLocation: vg.google?.location || '',
    googleImageParallelLimit: clampParallel(vx.parallelLimit, vx.parallelLimitBounds || bounds),
    googleVideoParallelLimit: clampParallel(vg.google?.parallelLimit, vg.google?.parallelLimitBounds || bounds),
    geminiEnabled: gw.enabled === true,
    geminiImageParallelLimit: clampParallel(gw.parallelLimit, gw.parallelLimitBounds || bounds),
    geminiVideoParallelLimit: clampParallel(vg.gemini?.parallelLimit, vg.gemini?.parallelLimitBounds || bounds),
    vivixVideoParallelLimit: clampParallel(vg.vivix?.parallelLimit, vg.vivix?.parallelLimitBounds || bounds),
    cleanC2PAByMode: Object.fromEntries(Object.entries(cleaners).map(([m, c]) => [m, c.cleanC2PA])),
    denoiseByMode: Object.fromEntries(Object.entries(cleaners).map(([m, c]) => [m, c.denoise])),
    // Load every target entry whole (including videoModel keys this tab
    // doesn't edit) — an entry is saved as one unit when it changes.
    renderDefaults: (s?.renderDefaults && typeof s.renderDefaults === 'object') ? s.renderDefaults : {},
    // Video pin: normalize the mode ('auto'/blank → '', i.e. no pin) for the select.
    videoGenMode: normalizeRenderPinValue(vg.mode) || '',
    localVideoModelId: vg.defaultModelId || '',
    videoGenDisplaySleep: vg.displaySleep === true,
  };
  return { values, bounds };
};

// Per-surface render defaults (#3231). Entries with no effective pin are
// dropped so settings.json doesn't accumulate `{ imageMode: 'auto' }` no-ops
// for every surface the user merely glanced at.
const pruneRenderDefaults = (rd) => Object.fromEntries(
  Object.entries(rd).filter(([, entry]) => entry && Object.values(entry).some(
    (v) => typeof v === 'string' && v.trim() && v !== RENDER_TARGET_BACKEND_AUTO,
  )),
);

// What the server will hold after a save: the form, normalized the way the
// inputs are reflected back afterwards (trimmed paths/models, clamped
// parallel limit, pruned render defaults).
const normalizeMediaForm = (f, parallelBounds) => ({
  ...f,
  sdapiUrl: normalizeUrl(f.sdapiUrl),
  codexPath: f.codexPath.trim(),
  codexModel: f.codexModel.trim(),
  codexEffort: f.codexEffort.trim(),
  codexParallelLimit: clampParallel(f.codexParallelLimit, parallelBounds),
  grokPath: f.grokPath.trim(),
  grokAspectRatio: f.grokAspectRatio.trim(),
  grokImageParallelLimit: clampParallel(f.grokImageParallelLimit, parallelBounds),
  grokVideoParallelLimit: clampParallel(f.grokVideoParallelLimit, parallelBounds),
  agyPath: f.agyPath.trim(),
  agyModel: f.agyModel.trim(),
  agyImageParallelLimit: clampParallel(f.agyImageParallelLimit, parallelBounds),
  runwayImageParallelLimit: clampParallel(f.runwayImageParallelLimit, parallelBounds),
  runwayVideoParallelLimit: clampParallel(f.runwayVideoParallelLimit, parallelBounds),
  falImageParallelLimit: clampParallel(f.falImageParallelLimit, parallelBounds),
  falVideoParallelLimit: clampParallel(f.falVideoParallelLimit, parallelBounds),
  higgsfieldImageParallelLimit: clampParallel(f.higgsfieldImageParallelLimit, parallelBounds),
  higgsfieldVideoParallelLimit: clampParallel(f.higgsfieldVideoParallelLimit, parallelBounds),
  googleImageParallelLimit: clampParallel(f.googleImageParallelLimit, parallelBounds),
  googleVideoParallelLimit: clampParallel(f.googleVideoParallelLimit, parallelBounds),
  geminiImageParallelLimit: clampParallel(f.geminiImageParallelLimit, parallelBounds),
  geminiVideoParallelLimit: clampParallel(f.geminiVideoParallelLimit, parallelBounds),
  vivixVideoParallelLimit: clampParallel(f.vivixVideoParallelLimit, parallelBounds),
  googleProjectId: f.googleProjectId.trim(),
  googleLocation: f.googleLocation.trim(),
  renderDefaults: pruneRenderDefaults(f.renderDefaults),
});

// Every settings field this drawer owns, grouped by the slice PATCH that
// persists it (server: settingsSlicePartialSchemas). The server merges per
// field inside the selected slice, so a save sends only the fields that
// changed since load and never a snapshot of a sibling — a value VideoGen's
// LocalSetupPanel patched after the drawer opened (`imageGen.local.pythonPath`)
// or a hand-edited key the drawer never renders (`imageGen.local.steps`)
// survives. Cleared strings travel as '' (every reader falls back on a blank);
// the two pins readers coerce with `||` go as null so an un-pin needs no
// sentinel string. `renderDefaults` merges per target, so a cleared surface
// is an explicit null.
const sliceFieldsOf = (f) => ({
  imageGen: { mode: f.mode, sdapiUrl: f.sdapiUrl },
  'imageGen.external': { sdapiUrl: f.sdapiUrl, cleanC2PA: f.cleanC2PAByMode.external, denoise: f.denoiseByMode.external },
  'imageGen.local': {
    pythonPath: f.pythonPath || null,
    modelId: f.localModelId || null,
    cleanC2PA: f.cleanC2PAByMode.local,
    denoise: f.denoiseByMode.local,
  },
  'imageGen.codex': {
    enabled: f.codexEnabled, codexPath: f.codexPath, model: f.codexModel, effort: f.codexEffort,
    parallelLimit: f.codexParallelLimit, cleanC2PA: f.cleanC2PAByMode.codex, denoise: f.denoiseByMode.codex,
  },
  'imageGen.grok': {
    enabled: f.grokEnabled, grokPath: f.grokPath, aspectRatio: f.grokAspectRatio,
    parallelLimit: f.grokImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.grok, denoise: f.denoiseByMode.grok,
  },
  'imageGen.agy': {
    enabled: f.agyEnabled, agyPath: f.agyPath, model: f.agyModel,
    parallelLimit: f.agyImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.agy, denoise: f.denoiseByMode.agy,
  },
  'imageGen.runway': {
    enabled: f.runwayEnabled, model: f.runwayModel, resolution: f.runwayResolution, deleteAfterDownload: f.runwayDeleteAfterDownload,
    parallelLimit: f.runwayImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.runway, denoise: f.denoiseByMode.runway,
  },
  'imageGen.fal': {
    enabled: f.falEnabled, model: isPlausibleFalEndpointId(f.falModel) ? f.falModel.trim() : '', deleteAfterDownload: f.falDeleteAfterDownload,
    parallelLimit: f.falImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.fal, denoise: f.denoiseByMode.fal,
  },
  'imageGen.higgsfield': {
    enabled: f.higgsfieldEnabled, model: higgsfieldImageFamily(f.higgsfieldModel) ? f.higgsfieldModel : '',
    deleteAfterDownload: f.higgsfieldDeleteAfterDownload, parallelLimit: f.higgsfieldImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.higgsfield, denoise: f.denoiseByMode.higgsfield,
  },
  'imageGen.google': {
    enabled: f.googleEnabled, model: googleImageFamily(f.googleModel) ? f.googleModel : '',
    parallelLimit: f.googleImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.google, denoise: f.denoiseByMode.google,
  },
  'imageGen.gemini': {
    enabled: f.geminiEnabled,
    parallelLimit: f.geminiImageParallelLimit,
    cleanC2PA: f.cleanC2PAByMode.gemini, denoise: f.denoiseByMode.gemini,
  },
  'videoGen.grok': {
    parallelLimit: f.grokVideoParallelLimit,
  },
  'videoGen.gemini': {
    parallelLimit: f.geminiVideoParallelLimit,
  },
  'videoGen.vivix': {
    parallelLimit: f.vivixVideoParallelLimit,
  },
  'videoGen.fal': {
    parallelLimit: f.falVideoParallelLimit,
  },
  'videoGen.higgsfield': {
    parallelLimit: f.higgsfieldVideoParallelLimit,
  },
  'videoGen.google': {
    projectId: f.googleProjectId, location: f.googleLocation, parallelLimit: f.googleVideoParallelLimit,
  },
  'videoGen.runway': {
    parallelLimit: f.runwayVideoParallelLimit,
  },
  renderDefaults: Object.fromEntries(RENDER_TARGET_OPTIONS.map(({ id }) => [id, f.renderDefaults[id] ?? null])),
  videoGen: { mode: f.videoGenMode || null, defaultModelId: f.localVideoModelId || null, displaySleep: f.videoGenDisplaySleep },
});

// `[slicePath, partial]` pairs that move the persisted fields from `previous`
// to `next`; a slice with no changed field is not sent at all.
const diffSlicePatches = (next, previous) => {
  const before = sliceFieldsOf(previous);
  return Object.entries(sliceFieldsOf(next)).flatMap(([slicePath, fields]) => {
    const changed = Object.entries(fields)
      .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[slicePath][key]));
    return changed.length ? [[slicePath, Object.fromEntries(changed)]] : [];
  });
};

// `onDirtyStateChange({ isDirty, saving })` lets a hosting drawer guard its own dismissal (Esc, backdrop,
// X): closing the drawer only changes a search param, which the router guard inside this tab ignores.
export function ImageGenTab({ onDirtyStateChange }) {
  // Deep-linkable active sub-tab, backed by the `mediaTab` search param so the
  // open section survives reload/share and is reachable from a bookmark. A
  // stale/hand-edited value degrades to 'backend'.
  const [mediaTab, setMediaTab] = useDrawerTab('mediaTab', 'backend', MEDIA_TAB_IDS);

  // Server-authoritative bounds for the parallel-limit input. Populated from
  // /api/settings's `imageGen.codex.parallelLimitBounds`; falls back to local
  // constants until the first fetch resolves.
  const [parallelBounds, setParallelBounds] = useState(PARALLEL_FALLBACK);
  const [status, setStatus] = useState(null);
  const [checkingTab, setCheckingTab] = useState(null);
  const [toolRegistered, setToolRegistered] = useState(false);
  const [codexToolRegistered, setCodexToolRegistered] = useState(false);
  const [grokToolRegistered, setGrokToolRegistered] = useState(false);
  const [agyToolRegistered, setAgyToolRegistered] = useState(false);

  // Hosted-provider keys (fal.ai, reactor.inc, Runway, Higgsfield, Google Cloud, Vivix) are write-only
  // and entered in Settings > Credentials (#21638). This tab reads only presence + source from
  // the shared credential inventory (GET /api/settings/credentials) to show their status.
  const [credentialRows, setCredentialRows] = useState({ fal: null, reactor: null, runway: null, higgsfield: null, 'google-cloud': null, vivix: null });

  const refreshCredentialRows = useCallback(() => {
    getCredentialInventory({ silent: true })
      .then((data) => {
        const rows = data?.credentials || [];
        setCredentialRows({
          fal: rows.find((row) => row.id === 'fal') || null,
          reactor: rows.find((row) => row.id === 'reactor') || null,
          runway: rows.find((row) => row.id === 'runway') || null,
          higgsfield: rows.find((row) => row.id === 'higgsfield') || null,
          'google-cloud': rows.find((row) => row.id === 'google-cloud') || null,
          vivix: rows.find((row) => row.id === 'vivix') || null,
        });
      })
      .catch(() => {});
  }, []);

  useEffect(() => { refreshCredentialRows(); }, [refreshCredentialRows]);

  // Probe the provider whose tab is open (undefined → the saved default
  // backend). Every result is tagged with the tab that asked for it and only
  // rendered under that tab, so neither a tab switch nor a probe still in
  // flight can show one provider's answer under another provider's panel.
  const activeTab = MEDIA_TABS.find((t) => t.id === mediaTab);
  const probeMode = activeTab?.probeMode;

  // Results stay tagged by tab (a late answer is still the answer for the tab that asked), but the
  // in-flight flag belongs to the newest probe only: an older probe finishing must not clear it, and a
  // probe running for another tab must not disable this tab's Test Connection.
  const checkSeqRef = useRef(0);
  const checking = checkingTab === mediaTab;
  const checkStatus = useCallback(() => {
    const seq = ++checkSeqRef.current;
    setCheckingTab(mediaTab);
    getImageGenStatus(probeMode, undefined, { silent: true })
      .then((result) => setStatus({ ...result, forTab: mediaTab }))
      .catch(() => setStatus({ connected: false, reason: 'Check failed', forTab: mediaTab }))
      .finally(() => { if (seq === checkSeqRef.current) setCheckingTab(null); });
  }, [probeMode, mediaTab]);
  const tabStatus = status?.forTab === mediaTab ? status : null;
  const statusReadiness = imageGenReadiness(status);
  const statusReady = statusReadiness === 'ready';
  const statusUnknown = statusReadiness === 'unknown';
  // Registers or refreshes the CoS tool entries that mirror the saved image backends. The four entries
  // are independent, so they sync in parallel; each reports its own failure and none blocks the save.
  const syncImageTools = async (next) => {
    const { mode, pythonPath, codexEnabled, grokEnabled, agyEnabled } = next;
    const url = next.sdapiUrl || undefined;
    const sdEnabled = mode === IMAGE_GEN_MODE.EXTERNAL ? !!url
      : mode === IMAGE_GEN_MODE.LOCAL && isLocalImageConfigured({ pythonPath, modelId: next.localModelId }, mode);
    const sdToolData = {
      name: mode === IMAGE_GEN_MODE.EXTERNAL ? 'Stable Diffusion (External)' : (mode === IMAGE_GEN_MODE.LOCAL ? 'Image Generation (Local)' : 'Stable Diffusion'),
      category: 'image-generation',
      description: 'Generate images via the active PortOS image gen backend',
      enabled: sdEnabled,
      config: { mode, sdapiUrl: url, pythonPath },
      promptHints: 'Use POST /api/image-gen/generate with { prompt, negativePrompt, width, height, steps }. Use POST /api/image-gen/avatar for character portraits.',
    };
    const grokToolData = {
      name: 'Grok Imagegen',
      category: 'image-generation',
      description: 'Generate images via the Grok Build CLI built-in image_gen tool. Requires a Grok plan that includes image generation.',
      enabled: grokEnabled,
      config: { grokPath: next.grokPath || undefined, aspectRatio: next.grokAspectRatio || undefined },
      promptHints: 'Use POST /api/image-gen/generate with { prompt, mode: "grok" } — or call the image_generate voice tool with provider: "grok".',
    };
    const codexToolData = {
      name: 'Codex Imagegen',
      category: 'image-generation',
      description: 'Generate images via the Codex CLI built-in image_gen tool ($imagegen prompt prefix). Requires a Codex plan that includes image_gen.',
      enabled: codexEnabled,
      config: { codexPath: next.codexPath || undefined, model: next.codexModel || undefined, effort: next.codexEffort || undefined },
      promptHints: 'Use POST /api/image-gen/generate with { prompt, mode: "codex" } — or call the image_generate voice tool with provider: "codex".',
    };
    const agyToolData = {
      name: 'Agy Imagegen',
      category: 'image-generation',
      description: 'Generate and edit images through the Antigravity CLI image tool.',
      enabled: agyEnabled,
      config: { agyPath: next.agyPath || undefined, model: next.agyModel || undefined },
      promptHints: 'Use POST /api/image-gen/generate with { prompt, mode: "agy" } — or call image_generate with provider: "agy". For an edit, add initImageFile and/or referenceImageFiles.',
    };

    const syncTool = async ({ id, registered, data, shouldCreate, onCreated, errLabel }) => {
      if (registered) {
        return updateTool(id, data, { silent: true }).catch((err) => toast.error(err.message || `Failed to update ${errLabel}`));
      }
      if (shouldCreate) {
        try {
          await registerTool({ id, ...data }, { silent: true });
          onCreated?.();
        } catch (err) {
          toast.error(err.message || `Failed to register ${errLabel}`);
        }
      }
    };

    await Promise.all([
      syncTool({
        id: SDAPI_TOOL_ID, registered: toolRegistered, data: sdToolData,
        shouldCreate: sdEnabled, onCreated: () => setToolRegistered(true),
        errLabel: 'Agent Ops tools registry',
      }),
      syncTool({
        id: CODEX_TOOL_ID, registered: codexToolRegistered, data: codexToolData,
        shouldCreate: codexEnabled, onCreated: () => setCodexToolRegistered(true),
        errLabel: 'Codex Imagegen tool',
      }),
      syncTool({
        id: GROK_TOOL_ID, registered: grokToolRegistered, data: grokToolData,
        shouldCreate: grokEnabled, onCreated: () => setGrokToolRegistered(true),
        errLabel: 'Grok Imagegen tool',
      }),
      syncTool({
        id: AGY_TOOL_ID, registered: agyToolRegistered, data: agyToolData,
        shouldCreate: agyEnabled, onCreated: () => setAgyToolRegistered(true),
        errLabel: 'Agy Imagegen tool',
      }),
    ]);

  };

  // The settings slices and the tools list load together; a failure of either is a load failure.
  const { values, saved, isDirty, set, state, loadError, retry, save, saving, discard, guard } = useSettingsSlice({
    initial: EMPTY_MEDIA_FORM,
    load: async () => {
      const [settings, tools] = await Promise.all([getSettings({ silent: true }), getToolsList({ silent: true })]);
      return { loaded: mediaFormFromSettings(settings), tools };
    },
    read: ({ loaded }) => loaded.values,
    onLoaded: ({ loaded, tools }) => {
      setParallelBounds(loaded.bounds);
      setToolRegistered(tools.some((t) => t.id === SDAPI_TOOL_ID));
      setCodexToolRegistered(tools.some((t) => t.id === CODEX_TOOL_ID));
      setGrokToolRegistered(tools.some((t) => t.id === GROK_TOOL_ID));
      setAgyToolRegistered(tools.some((t) => t.id === AGY_TOOL_ID));
    },
    // One request per changed slice, in order, so the server's write queue merges each against the
    // freshest persisted settings. A failure part way leaves `saved` untouched: the next save re-sends
    // the same (idempotent) patches.
    write: (current, savedValues) => {
      const next = normalizeMediaForm(current, parallelBounds);
      return { next, patches: diffSlicePatches(next, savedValues) };
    },
    send: async ({ next, patches }) => {
      for (const [slicePath, partial] of patches) await patchSettingsSlice(slicePath, partial, { silent: true });
      return next;
    },
    normalizeResult: (_normalized, next) => next,
    successMessage: 'Image gen settings saved',
    failureLabel: 'Failed to save settings',
    guardUnsaved: true,
  });
  useEffect(() => {
    onDirtyStateChange?.({ isDirty, saving });
  }, [onDirtyStateChange, isDirty, saving]);
  useEffect(() => () => onDirtyStateChange?.({ isDirty: false, saving: false }), [onDirtyStateChange]);
  // The Local tab's own verdict, for the model IT has pinned — independent of
  // `status`, which follows whichever backend tab is active. Probed from the
  // drawer's first render so the verdict is ready when the Local tab opens.
  const localRuntime = useLocalImageRuntime(values.localModelId || LOCAL_IMAGEGEN_DEFAULT_MODEL);

  // The settings are persisted once the slices land; the tool registry sync follows on its own and
  // reports each failure itself, so a slow registry never holds the form dirty.
  const handleSave = () => save({ onSaved: (next) => { void syncImageTools(next); } });
  const form = { values, saved, isDirty, set };

  if (state === 'loading') return <PageSkeleton header="none" label="Loading image generation settings" cards={3} sidebar={false} />;
  if (state === 'load-failed') return <ListLoadError what="image generation settings" error={loadError} onRetry={retry} />;

  return (
    <div className="space-y-4">
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved image generation settings?"
        label="Discard unsaved image generation settings"
        onDiscard={() => { discard(); guard.proceed(); }}
      />
      {/* Sub-navigation — groups this long settings surface into tabs so no
          single scroll is page-length. Internal to the component so it renders
          identically inside a plain Drawer or the Settings page. */}
      <TabPills
        tabs={MEDIA_TABS}
        activeTab={mediaTab}
        onChange={setMediaTab}
        variant="pills"
        mobileCompact
        ariaLabel="Media generation settings sections"
        controlsIdPrefix="media-settings-tabpanel"
      />

      <div
        id={`media-settings-tabpanel-${mediaTab}`}
        role="tabpanel"
        aria-labelledby={tabButtonId('media-settings-tabpanel', mediaTab)}
        className="space-y-5"
      >
        <ImageGenBackendSections
          mediaTab={mediaTab}
          form={form}
          credentialRows={credentialRows}
        />
        <ImageGenProviderSections
          mediaTab={mediaTab}
          form={form}
          parallelBounds={parallelBounds}
          runwayCredential={credentialRows.runway}
          falCredential={credentialRows.fal}
          higgsfieldCredential={credentialRows.higgsfield}
          googleCredential={credentialRows['google-cloud']}
          vivixCredential={credentialRows.vivix}
          localRuntime={localRuntime}
          onStatusRecheck={checkStatus}
        />
        <ImageGenServiceSections mediaTab={mediaTab} form={form} />
      </div>

      {/* Persistent global save + status bar — applies across every tab since
          Save persists the whole imageGen config. Test Connection probes the
          provider whose tab is open (falling back to the saved default backend
          on the non-provider tabs). Kept outside the tab panel so it's
          reachable no matter which section is open. */}
      <div className="flex flex-wrap items-center gap-3 pt-3 border-t border-port-border">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || !isDirty}
          className="port-btn port-btn-primary flex gap-2 min-h-[40px]"
        >
          {saving ? <BrailleSpinner /> : <Save size={14} />}
          Save
        </button>
        <button
          type="button"
          onClick={checkStatus}
          disabled={checking || isDirty}
          className="flex items-center gap-2 px-4 py-2 bg-port-border hover:bg-port-border/70 text-white text-sm rounded-lg transition-colors disabled:opacity-50 min-h-[40px]"
          title={isDirty
            ? 'Save settings first to test'
            : `Probe ${probeMode ? activeTab.label : 'the active backend'}`}
        >
          {checking ? <BrailleSpinner /> : <Zap size={14} />}
          Test Connection
        </button>
        {tabStatus && (
          <span role={statusReady ? 'status' : 'alert'} className={`text-sm ${statusReady ? 'text-port-success' : statusUnknown ? 'text-port-warning' : 'text-port-error'}`}>
            {statusReady
              ? `Ready — ${status.mode} — ${status.model || status.pythonPath}`
              : `${statusUnknown ? 'Could not verify' : 'Unavailable'} — ${status.reason || 'Not connected'}`}
          </span>
        )}
        <TechnicalDetails text={tabStatus?.technicalDetail} className="text-port-text-muted" />
      </div>

      {/* CoS integration footer */}
      <div className="text-xs text-gray-500 px-1 flex items-center gap-2">
        {toolRegistered && (
          <>
            <Wrench className="w-3 h-3" />
            Registered as Agent Ops tool — agents can use this backend for briefings, avatars, and visual content.
          </>
        )}
      </div>
    </div>
  );
}

export default ImageGenTab;
