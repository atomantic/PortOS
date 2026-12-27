import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from '../../lib/router/index.js';
import { ScanEye, ChevronDown, ChevronUp, Image as ImageIcon, Film, X, Copy } from '../icons';
import ProviderModelSelector from '../ProviderModelSelector';
import { formatDateTime } from '../../lib/formatters';
import useProviderModels from '../../hooks/useProviderModels';
import { isCompositeProviderId } from '../../lib/providers/providerRef.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import useVisionModelIds from '../../hooks/useVisionModelIds';
import GalleryImagePicker from '../imageGen/GalleryImagePicker';
import GalleryVideoPicker from '../videoGen/GalleryVideoPicker';
import Modal from '../ui/Modal';
import { FormField } from '../ui/FormField';
import { promptFromMedia, promptFromNativeVideo, listMediaPromptExaminations, getMediaPromptExamination } from '../../services/apiMediaJobs';
import {
  isVisionCapableCliProvider,
  pickDefaultLocalVisionProvider,
  visionLocalModelFilter,
} from '../../lib/localModelHeuristics';
import { copyToClipboard } from '../../lib/clipboard';
import { safeReadStorage, safeRemoveStorage, safeWriteStorage } from '../../lib/safeStorage';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';

const HISTORY_EVENTS = ['media-prompt-history:changed'];

const LS_KEY_PROVIDER = 'portos_prompt_from_media_provider';
const LS_KEY_MODEL = 'portos_prompt_from_media_model';
const LS_KEY_EFFORT = 'portos_prompt_from_media_effort';
const secondaryAction = 'min-h-[36px] rounded-lg border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:bg-port-border/50 focus-visible:outline-port-accent disabled:opacity-50';
const primaryAction = 'port-studio-btn port-studio-btn-primary gap-1.5 min-h-[36px]';

const visionProviderFilter = (p) => p.enabled && (p.type === 'api' || isVisionCapableCliProvider(p));

function sourceFromItem(item) {
  if (!item) return null;
  if (item.kind === 'upload') {
    return { sourceKind: 'upload', filename: item.filename, previewUrl: item.previewUrl || null, label: item.label || item.filename };
  }
  if (item.kind === 'video') {
    return { sourceKind: 'video', videoId: item.id, filename: item.filename, previewUrl: item.previewUrl || null, label: item.prompt || item.filename };
  }
  return { sourceKind: 'image', filename: item.filename, previewUrl: item.previewUrl || `/data/images/${item.filename}`, label: item.prompt || item.filename };
}

function SourceThumb({ source }) {
  if (!source) return null;
  if (source.previewUrl) {
    return <img src={source.previewUrl} alt="" className="w-16 h-16 rounded object-cover bg-port-bg" />;
  }
  return (
    <div className="w-16 h-16 rounded bg-port-bg border border-port-border flex items-center justify-center text-gray-500">
      {source.sourceKind === 'image' ? <ImageIcon className="w-6 h-6" /> : <Film className="w-6 h-6" />}
    </div>
  );
}

/**
 * Pick a gallery still/clip (or upload one), choose a vision-capable
 * provider/model/effort, and reverse-engineer the image and/or video prompt
 * that would recreate something like it.
 *
 * `kindDefault` seeds the target checkboxes (`image` / `video` / `both`).
 * When `setPrompt` is passed (Image Gen / Video Gen), Apply fills the host
 * form. Otherwise the result offers "Open in Image Gen / Video Gen".
 * `onResult` (optional) fires with the full analysis payload after each
 * successful run, so a host (e.g. a mood-board item — #4188) can persist it.
 */
export default function PromptFromMedia({
  kindDefault = 'both',
  setPrompt,
  setNegativePrompt,
  applyKind,
  // Hard character cap the video backend the host is composing for enforces
  // (reactor.inc fast-h3: 800). Forwarded so the generated video prompt is
  // written inside the budget rather than coming back unrenderable.
  maxVideoPromptLength,
  initialSource = null,
  disabled = false,
  alwaysOpen = false,
  showHistory = !initialSource && !setPrompt,
  preferLocal = false,
  offerNativeVideo = false,
  onResult,
}) {
  const navigate = useNavigate();
  const idPrefix = useId();
  const { examinationId } = useParams();
  const [historyOffset, setHistoryOffset] = useState(0);
  const [detailError, setDetailError] = useState('');
  const [isOpen, setIsOpen] = useState(!!initialSource || alwaysOpen);
  const [source, setSource] = useState(() => sourceFromItem(initialSource));
  const [nativeConsentSource, setNativeConsentSource] = useState(null);
  const [nativeRunning, setNativeRunning] = useState(false);
  const mediaRequest = useRef(null);
  const [imagePickerOpen, setImagePickerOpen] = useState(false);
  const [videoPickerOpen, setVideoPickerOpen] = useState(false);
  const [wantImage, setWantImage] = useState(kindDefault !== 'video');
  const [wantVideo, setWantVideo] = useState(kindDefault !== 'image');
  const [effort, setEffort] = useState(() => (preferLocal ? '' : safeReadStorage(LS_KEY_EFFORT) || ''));
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [analysisError, setAnalysisError] = useState('');
  // Asset identity, not the host item's object identity, owns an analysis.
  // A socket/refetch can re-create the same item's metadata while it is running.
  const hostSource = sourceFromItem(initialSource);
  const hostSourceKey = hostSource ? JSON.stringify([hostSource.sourceKind, hostSource.filename, hostSource.videoId]) : null;
  const latestHostSource = useRef(hostSource);
  useLayoutEffect(() => { latestHostSource.current = hostSource; });
  const { idsByProvider: visionIds, defaultBackend } = useVisionModelIds(isOpen);
  const modelFilter = useCallback(
    (id, provider) => visionLocalModelFilter(id, provider, visionIds),
    [visionIds],
  );
  const preferInitialProvider = useMemo(
    () => (preferLocal
      ? (list, ctx) => pickDefaultLocalVisionProvider(list, { ...ctx, defaultBackend })
      : undefined),
    [preferLocal, defaultBackend],
  );

  const {
    providers,
    selectedProviderId,
    selectedModel,
    availableModels,
    setSelectedProviderId,
    setSelectedModel,
    loading: providersLoading,
    error: providersError,
    retry: retryProviders,
  } = useProviderModels({
    filter: visionProviderFilter,
    silent: true,
    withEffort: true,
    modelFilter,
    preferInitialProvider,
  });

  useEffect(() => {
    if (preferLocal || providersLoading || !providers.length) return;
    const savedProvider = safeReadStorage(LS_KEY_PROVIDER);
    const savedModel = safeReadStorage(LS_KEY_MODEL);
    if (isCompositeProviderId(savedProvider) || providers.some((p) => p.id === savedProvider)) {
      setSelectedProviderId(savedProvider);
      const provider = providers.find(p => p.id === savedProvider);
      if (savedModel && (!provider?.splashServing || provider.models.includes(savedModel))) setSelectedModel(savedModel);
    }
  }, [preferLocal, providers, providersLoading, setSelectedProviderId, setSelectedModel]);

  const { data: history, error: historyError, updateData: setHistory } = useSocketResource(
    ({ signal }) => listMediaPromptExaminations(historyOffset, { silent: true, signal }),
    { events: HISTORY_EVENTS, resourceKey: historyOffset, enabled: isOpen && showHistory },
  );

  const resetAnalysis = useCallback(() => {
    mediaRequest.current?.abort();
    mediaRequest.current = null;
    setRunning(false);
    setNativeRunning(false);
    setNativeConsentSource(null);
    setResult(null);
    setAnalysisError('');
  }, []);

  // Invalidate the old request as the new route or host source commits.
  useLayoutEffect(() => {
    resetAnalysis();
    setSource(examinationId ? null : latestHostSource.current);
    setDetailError('');
    if (examinationId) {
      const controller = new AbortController();
      mediaRequest.current = controller;
      getMediaPromptExamination(examinationId, { silent: true, signal: controller.signal }).then((record) => {
        if (mediaRequest.current !== controller) return;
        setSource(record.source);
        setResult({ ...record.result, examinationId: record.id });
      }).catch(() => {
        if (mediaRequest.current === controller) setDetailError('Saved examination could not be loaded.');
      }).finally(() => {
        if (mediaRequest.current === controller) mediaRequest.current = null;
      });
    }
    return () => {
      mediaRequest.current?.abort();
      mediaRequest.current = null;
    };
  }, [examinationId, hostSourceKey, resetAnalysis]);

  const selectMedia = (item) => {
    resetAnalysis();
    setSource(sourceFromItem(item));
    setDetailError('');
  };

  const clearMedia = () => {
    selectMedia(null);
    if (examinationId) navigate('/media/prompt', { replace: true });
  };

  const persistProvider = (id) => {
    if (id) safeWriteStorage(LS_KEY_PROVIDER, id);
    else safeRemoveStorage(LS_KEY_PROVIDER);
    safeRemoveStorage(LS_KEY_MODEL);
    safeRemoveStorage(LS_KEY_EFFORT);
  };

  const handleProviderChange = (id) => {
    setSelectedProviderId(id);
    setEffort('');
    if (!preferLocal) persistProvider(id);
  };

  const handleModelChange = (model) => {
    setSelectedModel(model);
    if (preferLocal) return;
    if (selectedProviderId) safeWriteStorage(LS_KEY_PROVIDER, selectedProviderId);
    if (model) safeWriteStorage(LS_KEY_MODEL, model);
    else safeRemoveStorage(LS_KEY_MODEL);
  };

  const handleEffortChange = (val) => {
    setEffort(val);
    if (preferLocal) return;
    if (val) safeWriteStorage(LS_KEY_EFFORT, val);
    else safeRemoveStorage(LS_KEY_EFFORT);
  };

  const targets = [
    ...(wantImage ? ['image'] : []),
    ...(wantVideo ? ['video'] : []),
  ];
  const canRun = !!source && targets.length > 0 && !!selectedProviderId && !running && !disabled;
  const canOfferNative = offerNativeVideo && source?.sourceKind === 'video' && /\.mp4$/i.test(source.filename || '');
  const canSendNative = canOfferNative && targets.length > 0 && !running && !disabled;

  const handleGenerate = async (useNative = false) => {
    if (mediaRequest.current) return;
    if (useNative) {
      if (!canSendNative || nativeConsentSource !== source) return;
    } else if (!canRun) {
      if (!source) toast.error('Pick an image or video first');
      else if (!targets.length) toast.error('Choose at least one of image or video prompt');
      else if (!selectedProviderId) toast.error('Select a vision-capable AI provider');
      return;
    }
    // The controller is both the immediate lock and the identity of this run.
    const controller = new AbortController();
    mediaRequest.current = controller;
    setRunning(true);
    setNativeRunning(useNative);
    setNativeConsentSource(null);
    setResult(null);
    setAnalysisError('');
    const payload = {
      sourceKind: source.sourceKind,
      filename: source.filename,
      videoId: source.videoId,
      targets,
      maxVideoPromptLength: maxVideoPromptLength > 0 ? maxVideoPromptLength : undefined,
    };
    const options = { signal: controller.signal };
    let data;
    try {
      data = await (useNative
        ? promptFromNativeVideo({ ...payload, cloudMediaConsent: true }, options)
        : promptFromMedia({
          ...payload, providerId: selectedProviderId, model: selectedModel || undefined, effort: effort || undefined,
        }, options));
    } catch (error) {
      if (mediaRequest.current === controller && !controller.signal.aborted) {
        setAnalysisError(error?.message || 'Analysis failed. Check your provider and try again.');
      }
    }
    if (mediaRequest.current !== controller) return;
    mediaRequest.current = null;
    setRunning(false);
    setNativeRunning(false);
    if (controller.signal.aborted) return;
    if (!data) {
      setAnalysisError(previous => previous || 'No analysis result was returned. Check your provider or examination history before trying again.');
      return;
    }
    setResult(data);
    // Name the trim rather than letting a cut prompt read as a thin analysis.
    if (data.videoPromptTruncated) {
      toast.warning(`Prompts ready — the video prompt was trimmed to fit the ${maxVideoPromptLength} character render limit`);
    } else {
      toast.success('Prompts ready');
    }
    if (onResult) onResult(data);
    if (data.examinationId) {
      if (showHistory) {
        setHistoryOffset(0);
        setHistory((previous) => ({
          items: [{ id: data.examinationId, createdAt: new Date().toISOString(), source }, ...(previous?.items || []).filter((entry) => entry.id !== data.examinationId)].slice(0, 20),
          hasMore: previous?.hasMore || previous?.items.length >= 20,
        }));
      }
      if (alwaysOpen && !initialSource && !setPrompt) navigate(`/media/prompt/${data.examinationId}`);
    }
  };

  const apply = (kind) => {
    if (!result) return;
    const prompt = kind === 'video' ? result.videoPrompt : result.imagePrompt;
    const negative = kind === 'video' ? result.videoNegativePrompt : result.imageNegativePrompt;
    if (!prompt) return;
    if (setPrompt && applyKind === kind) {
      setPrompt(prompt);
      if (setNegativePrompt && negative != null) setNegativePrompt(negative);
      toast.success(`${kind === 'video' ? 'Video' : 'Image'} prompt applied`);
      return;
    }
    const params = new URLSearchParams();
    params.set('prompt', prompt);
    if (negative) params.set('negativePrompt', negative);
    navigate(`/media/${kind}?${params.toString()}`);
  };

  const copyField = (text, label) => {
    if (text) copyToClipboard(text, `${label} copied`);
  };

  return (
    <div className="space-y-2 my-1">
      {!alwaysOpen && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setIsOpen((prev) => !prev)}
            disabled={disabled || running}
            className="inline-flex items-center gap-1.5 text-xs text-port-accent hover:text-port-accent/80 font-medium transition-colors disabled:opacity-50 min-h-[36px] px-1"
            aria-expanded={isOpen}
            aria-label="Toggle prompt from media"
          >
            <ScanEye className="w-3.5 h-3.5" />
            <span>Prompt from media</span>
            {isOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        </div>
      )}

      {isOpen && (
        <div className={alwaysOpen ? 'space-y-3' : 'p-3 bg-port-bg/70 border border-port-border rounded-lg space-y-3'}>
          {showHistory && (
            <details className="space-y-2">
              <summary className="text-sm text-white cursor-pointer min-h-[36px]">Saved examinations</summary>
              <p className="text-xs text-gray-400">Each analysis saves both requested prompts. Reopen a reference to render either without analyzing again.</p>
              {historyError && <p role="alert" className="text-xs text-port-warning">Could not load examination history.</p>}
              {history?.items.map((entry) => (
                <button key={entry.id} type="button" disabled={running} onClick={() => navigate(`/media/prompt/${entry.id}`)}
                  className="block text-left text-xs text-port-accent break-all min-h-[36px]">
                  {entry.source.filename || entry.source.videoId} · {formatDateTime(entry.createdAt)}
                </button>
              ))}
              {history && !history.items.length && <p className="text-xs text-gray-400">No saved examinations yet.</p>}
              <div className="flex gap-3 text-xs text-port-accent">
                {historyOffset > 0 && <button type="button" onClick={() => setHistoryOffset((value) => Math.max(0, value - 20))}>Previous examinations</button>}
                {history?.hasMore && <button type="button" onClick={() => setHistoryOffset((value) => value + 20)}>Older examinations</button>}
              </div>
            </details>
          )}
          {detailError && <p role="alert" className="text-xs text-port-warning">{detailError}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setImagePickerOpen(true)}
              disabled={disabled}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-port-border text-xs text-gray-200 hover:border-port-accent hover:text-white disabled:opacity-50 min-h-[36px]"
            >
              <ImageIcon className="w-3.5 h-3.5" /> Pick image
            </button>
            <button
              type="button"
              onClick={() => setVideoPickerOpen(true)}
              disabled={disabled}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-port-border text-xs text-gray-200 hover:border-port-accent hover:text-white disabled:opacity-50 min-h-[36px]"
            >
              <Film className="w-3.5 h-3.5" /> Pick video
            </button>
          </div>

          {source && (
            <div className="flex items-center gap-3">
              <SourceThumb source={source} />
              <div className="min-w-0 flex-1">
                <div className="text-xs text-gray-300 truncate">{source.label || source.filename || source.videoId}</div>
                <div className="text-[10px] uppercase tracking-wide text-gray-500">
                  {source.sourceKind === 'video' ? 'Gallery video' : source.sourceKind === 'upload' ? 'Upload' : 'Gallery image'}
                </div>
              </div>
              <button
                type="button"
                onClick={clearMedia}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-gray-400 hover:text-white"
                aria-label="Clear selected media"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="flex flex-wrap gap-4">
            <label htmlFor={`${idPrefix}-want-image`} className="inline-flex items-center gap-2 text-xs text-gray-300 min-h-[36px]">
              <input
                id={`${idPrefix}-want-image`}
                type="checkbox"
                checked={wantImage}
                onChange={(e) => setWantImage(e.target.checked)}
                disabled={disabled || running}
                className="accent-port-accent"
              />
              Image prompt
            </label>
            <label htmlFor={`${idPrefix}-want-video`} className="inline-flex items-center gap-2 text-xs text-gray-300 min-h-[36px]">
              <input
                id={`${idPrefix}-want-video`}
                type="checkbox"
                checked={wantVideo}
                onChange={(e) => setWantVideo(e.target.checked)}
                disabled={disabled || running}
                className="accent-port-accent"
              />
              Video prompt
            </label>
          </div>

          <ProviderModelSelector
            providers={providers}
            selectedProviderId={selectedProviderId}
            selectedModel={selectedModel}
            availableModels={availableModels}
            onProviderChange={handleProviderChange}
            onModelChange={handleModelChange}
            effort={effort}
            onEffortChange={handleEffortChange}
            disabled={disabled || running || providersLoading}
            layout="stacked"
          />

          {providersError && providers.length === 0 && !providersLoading && (
            <ListLoadError what="AI providers" error={providersError} onRetry={retryProviders} />
          )}
          {!providersError && providers.length === 0 && !providersLoading && (
            <p className="text-xs text-port-warning">No vision-capable providers are enabled. Add an API VLM or a Claude/Codex/Grok/Antigravity CLI in {PROVIDERS_PAGE_BREADCRUMB}.</p>
          )}

          {canOfferNative && nativeConsentSource === source && (
            <div className="space-y-2 rounded-lg border border-port-border p-3 text-xs text-gray-300">
              <p>Send this full clip and its audio to OpenAI (api.openai.com) for GPT-6.3 Astra analysis. Your OpenAI project may incur charges.</p>
              <p>PortOS requests deletion of the uploaded file after the run. OpenAI may retain processing copies under its data controls.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={primaryAction} disabled={!canSendNative} onClick={() => handleGenerate(true)}>
                  Send clip to OpenAI
                </button>
                <button type="button" className={secondaryAction} onClick={() => setNativeConsentSource(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            {canOfferNative && !nativeRunning && nativeConsentSource !== source && (
              <button type="button" className={secondaryAction} disabled={!canSendNative} onClick={() => setNativeConsentSource(source)}>
                Try native video
              </button>
            )}
            {nativeRunning && (
              <button type="button" className={secondaryAction} onClick={() => mediaRequest.current?.abort()}>
                Cancel native analysis
              </button>
            )}
            <button
              type="button"
              onClick={() => handleGenerate()}
              disabled={!canRun}
              className={primaryAction}
            >
              {running ? <><BrailleSpinner /><span>Reading media…</span></> : <><ScanEye className="w-3.5 h-3.5" /><span>Create prompt</span></>}
            </button>
          </div>

          {analysisError && <p role="alert" className="text-xs text-port-warning">{analysisError}</p>}
          {result && (
            <div className="space-y-3 pt-1">
              {result.rationale && (
                <p className="text-xs text-gray-300 bg-port-bg border border-port-border rounded-lg p-2">{result.rationale}</p>
              )}
              {result.imagePrompt != null && (
                <PromptResultField
                  label="Image prompt"
                  value={result.imagePrompt}
                  negative={result.imageNegativePrompt}
                  onCopy={() => copyField(result.imagePrompt, 'Image prompt')}
                  onApply={() => apply('image')}
                  applyLabel={setPrompt && applyKind === 'image' ? 'Use as prompt' : 'Open in Image Gen'}
                />
              )}
              {result.videoPrompt != null && (
                <PromptResultField
                  label="Video prompt"
                  value={result.videoPrompt}
                  negative={result.videoNegativePrompt}
                  onCopy={() => copyField(result.videoPrompt, 'Video prompt')}
                  onApply={() => apply('video')}
                  applyLabel={setPrompt && applyKind === 'video' ? 'Use as prompt' : 'Open in Video Gen'}
                />
              )}
            </div>
          )}
        </div>
      )}

      <GalleryImagePicker
        open={imagePickerOpen}
        onClose={() => setImagePickerOpen(false)}
        allowUpload
        onSelect={selectMedia}
      />
      <GalleryVideoPicker
        uploadToGallery
        open={videoPickerOpen}
        onClose={() => setVideoPickerOpen(false)}
        allowUpload
        onSelect={selectMedia}
      />
    </div>
  );
}

function PromptResultField({ label, value, negative, onCopy, onApply, applyLabel }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] uppercase tracking-wide text-gray-500">{label}</span>
        <div className="flex items-center gap-1">
          <button type="button" onClick={onCopy} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-gray-400 hover:text-white hover:bg-port-border/50" aria-label={`Copy ${label}`}>
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onApply}
            className="port-btn port-btn-primary px-2 py-1 text-[11px] min-h-[32px]"
          >
            {applyLabel}
          </button>
        </div>
      </div>
      <textarea
        aria-label={label}
        readOnly
        value={value}
        rows={4}
        className="w-full bg-port-bg border border-port-border rounded-lg p-2 text-xs text-white resize-y"
      />
      {negative ? (
        <FormField label={`${label} negative`} labelClassName="block text-[11px] uppercase tracking-wide text-gray-500 mb-1">
          <textarea readOnly value={negative} rows={2} className="w-full bg-port-bg border border-port-border rounded-lg p-2 text-xs text-gray-300 resize-y" />
        </FormField>
      ) : null}
    </div>
  );
}

// `kindDefault` / `onResult` pass through to PromptFromMedia; `children`
// render above the analyzer in the scroll area — a host can slot in the
// item's stored analysis (mood boards — #4188).
export function PromptFromMediaModal({ item, open, onClose, kindDefault = 'both', preferLocal = false, onResult, children }) {
  if (!open || !item) return null;
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      zIndexClassName="z-[70]"
      backdropClassName="bg-black/80"
      ariaLabelledBy="prompt-from-media-title"
      panelClassName="overflow-hidden bg-port-card border border-port-border rounded-xl shadow-2xl flex flex-col"
    >
      <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-port-border">
        <div className="flex items-center gap-2 min-w-0">
          <ScanEye className="w-4 h-4 text-port-accent shrink-0" />
          <h2 id="prompt-from-media-title" className="text-sm font-semibold text-white">Prompt from this</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded text-gray-400 hover:text-white hover:bg-port-border/50 min-h-[44px] min-w-[44px] flex items-center justify-center"
          aria-label="Close"
        >
          <X className="w-4 h-4" />
        </button>
      </header>
      <div className="flex-1 overflow-y-auto p-4">
        {children}
        <PromptFromMedia
          kindDefault={kindDefault}
          initialSource={item}
          alwaysOpen
          showHistory={false}
          preferLocal={preferLocal}
          onResult={onResult}
        />
      </div>
    </Modal>
  );
}
