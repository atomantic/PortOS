/**
 * Owns Image Gen URL handoff state machines: `?lora=` test setup, `?remix=` gallery
 * restoration, and legacy query-parameter restoration.
 *
 * Use when: Image Gen form hooks that need URL-driven handoffs separated from
 * form field state and image-input lifecycles.
 */

import { useMindRenderProposal } from '../media/useMindRenderProposal';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import { appendTriggerWords } from '../../lib/loraTriggers';
import { loraCompatKey, loraCompatKeysMatch, loraFamilyOf } from '../../lib/runnerFamilies';
import { IMAGE_GEN_MODE, imageGenReadiness } from '../../lib/imageGenBackends';
import { isHardwareCompatible } from '../../lib/systemCapabilities';
import { getGalleryImages, getImageGenStatus } from '../../services/apiImageVideo.js';
import { withRecordFiling } from '../../lib/filmFiling';

const IMAGE_GEN_RESTORE_PARAM_KEYS = ['prompt', 'negativePrompt', 'modelId', 'width', 'height', 'seed', 'steps', 'guidance', 'quantize'];
const IMAGE_GEN_HANDOFF_PARAM_KEYS = ['remix', ...IMAGE_GEN_RESTORE_PARAM_KEYS, 'initImageFile'];

export function useImageGenHandoffs({
  searchParams,
  setSearchParams,
  handoffStylePreset,
  handoffReferenceFiles,
  mountedRef,
  isLocalMode,
  remoteTargetActive,
  availableBackends,
  savedLocalModelId,
  settingsLoadFailed,
  modelCatalog,
  loraCatalog,
  modelId,
  currentModel,
  currentCompatKey,
  selectedLoras,
  switchMode,
  handleRemix,
  restoreUrlInitImage,
  restoreReferenceImages,
  setters,
}) {
  const {
    setPrompt,
    setNegativePrompt,
    setOptionsOpen,
    setStylePreset,
    setSelectedUniverse,
    setModelId,
    setWidth,
    setHeight,
    setSteps,
    setGuidance,
    setSeed,
    setQuantize,
    setSelectedLoras,
  } = setters;

  useMindRenderProposal({
    id: searchParams.get('mindRenderProposal'), kind: 'image',
    setSearchParams, setPrompt, setNegativePrompt, setStylePreset, setSelectedUniverse,
  });

  const models = modelCatalog.items;
  const modelsLoaded = modelCatalog.state !== 'loading';
  const modelsLoadFailed = modelCatalog.state === 'error';
  const availableLoras = loraCatalog.items;
  const lorasLoaded = loraCatalog.state !== 'loading';
  const lorasLoadFailed = loraCatalog.state === 'error';

  const loraFilenameFromUrl = searchParams.get('lora');
  const loraLookupSequenceRef = useRef(0);
  const [loraHandoff, setLoraHandoff] = useState(() => (loraFilenameFromUrl
    ? { filename: loraFilenameFromUrl, status: 'pending' } : null));
  const [remixHandoff, setRemixHandoff] = useState(null);
  const remixLookupSequenceRef = useRef(0);
  const remixHandoffPending = remixHandoff?.status === 'loading' || remixHandoff?.status === 'restoring';

  useEffect(() => {
    if (!loraFilenameFromUrl) return;
    setLoraHandoff((current) => (current?.filename === loraFilenameFromUrl
      ? current : { filename: loraFilenameFromUrl, status: 'pending' }));
  }, [loraFilenameFromUrl]);

  useEffect(() => {
    const sequence = ++loraLookupSequenceRef.current;
    if (loraHandoff?.status !== 'pending') return;
    // Settings must finish before switching: a late saved cloud default must
    // never overwrite this explicit, session-only Test intent.
    if (savedLocalModelId === null || !modelsLoaded || !lorasLoaded) return;
    const fail = (error) => {
      if (mountedRef.current && sequence === loraLookupSequenceRef.current) setLoraHandoff({ ...loraHandoff, status: 'error', error });
    };
    if (settingsLoadFailed || modelsLoadFailed || lorasLoadFailed) {
      fail('Could not load the LoRA test settings or catalogs. Reload this page to retry.');
      return;
    }
    const match = availableLoras.find((lora) => lora.filename === loraHandoff.filename);
    if (!match) {
      fail(`This LoRA is no longer installed. Install it from ${getNavPageForPath('/models/loras')?.breadcrumb || 'the LoRAs page'}, then try Test again.`);
      return;
    }
    if (!availableBackends.some((entry) => entry.id === IMAGE_GEN_MODE.LOCAL)) {
      fail('LoRA Test needs a local image backend. Configure one in Media Gen Settings → Local, then try Test again.');
      return;
    }
    const compatible = models.filter((model) => model.enabled !== false
      && isHardwareCompatible(model.hardwareCompatibility)
      && loraCompatKeysMatch(loraFamilyOf(match), loraCompatKey(model)));
    // Preserve a compatible current model, then prefer the install pin.
    const candidates = [...compatible].sort((a, b) => {
      const rank = (model) => (model.id === modelId ? 0 : model.id === savedLocalModelId ? 1 : 2);
      return rank(a) - rank(b);
    });
    const resolve = async () => {
      for (const model of candidates) {
        const probe = await getImageGenStatus(IMAGE_GEN_MODE.LOCAL, model.id, { silent: true }).catch(() => null);
        if (!mountedRef.current || sequence !== loraLookupSequenceRef.current) return;
        if (imageGenReadiness(probe) !== 'ready') continue;
        setModelId(model.id);
        switchMode(IMAGE_GEN_MODE.LOCAL);
        setOptionsOpen(true);
        setSelectedLoras([{
          filename: match.filename,
          name: match.name,
          scale: typeof match.recommendedScale === 'number' ? match.recommendedScale : 1.0,
        }]);
        setPrompt((current) => appendTriggerWords(current, match.triggerWords || []));
        setLoraHandoff({ filename: match.filename, status: 'resolved' });
        setSearchParams((previous) => {
          const next = new URLSearchParams(previous);
          next.delete('lora');
          return next;
        }, { replace: true });
        return;
      }
      fail('No compatible local image runtime is ready for this LoRA. Set up a matching model in Media Gen Settings → Local, then try Test again.');
    };
    resolve();
  }, [loraHandoff, savedLocalModelId, modelsLoaded, lorasLoaded, settingsLoadFailed,
    modelsLoadFailed, lorasLoadFailed, availableLoras, availableBackends, models, modelId,
    switchMode, setSearchParams, mountedRef, setModelId, setOptionsOpen, setSelectedLoras, setPrompt]);

  const dismissLoraHandoff = useCallback(() => {
    setLoraHandoff(null);
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete('lora');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  useEffect(() => {
    const initFile = searchParams.get('initImageFile');
    const present = IMAGE_GEN_RESTORE_PARAM_KEYS.filter((key) => searchParams.get(key) != null);
    if (!initFile && present.length === 0) return;
    const get = (key) => searchParams.get(key);
    if (handoffStylePreset) setStylePreset(handoffStylePreset);
    if (get('prompt')) {
      setPrompt(get('prompt'));
      setStylePreset(handoffStylePreset);
      setSelectedUniverse(null);
    }
    if (get('negativePrompt')) setNegativePrompt(get('negativePrompt'));
    if (get('modelId')) setModelId(get('modelId'));
    if (get('width')) setWidth(Number(get('width')));
    if (get('height')) setHeight(Number(get('height')));
    if (get('seed') != null) setSeed(get('seed'));
    if (get('steps')) setSteps(get('steps'));
    if (get('guidance')) setGuidance(get('guidance'));
    if (get('quantize')) setQuantize(get('quantize'));
    if (initFile) restoreUrlInitImage(initFile);
    if (searchParams.get('remix')) return;
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      IMAGE_GEN_HANDOFF_PARAM_KEYS.forEach((key) => next.delete(key));
      return next;
    }, { replace: true });
  }, []);

  // Reference images a caller preloads through router state (Film hands over the shot's cast sheets).
  useEffect(() => {
    if (Array.isArray(handoffReferenceFiles) && handoffReferenceFiles.length > 0) restoreReferenceImages(handoffReferenceFiles);
  }, []);

  // `record` is the one just applied: its shot files the render unless the URL already names one (#25007).
  const consumeRemixHandoff = useCallback((record) => {
    setSearchParams((previous) => {
      const next = record ? withRecordFiling(previous, record, { keepSlot: true }) : new URLSearchParams(previous);
      IMAGE_GEN_HANDOFF_PARAM_KEYS.forEach((key) => next.delete(key));
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const lookupRemixHandoff = useCallback((filename) => {
    const sequence = ++remixLookupSequenceRef.current;
    setRemixHandoff({ filename, status: 'loading' });
    getGalleryImages([filename], { silent: true }).then((items) => {
      if (sequence !== remixLookupSequenceRef.current) return;
      const record = items?.[0];
      setRemixHandoff(record
        ? { filename, status: 'restoring', record }
        : { filename, status: 'missing' });
    }).catch(() => {
      if (sequence === remixLookupSequenceRef.current) {
        setRemixHandoff({ filename, status: 'error' });
      }
    });
  }, []);

  const remixHandoffFilename = searchParams.get('remix');
  useEffect(() => {
    if (!remixHandoffFilename) return;
    lookupRemixHandoff(remixHandoffFilename);
    return () => { remixLookupSequenceRef.current += 1; };
  }, [remixHandoffFilename, lookupRemixHandoff]);

  useEffect(() => {
    if (!remixHandoff) return;
    if (remixHandoff.status === 'missing' || remixHandoff.status === 'error') {
      consumeRemixHandoff();
      return;
    }
    if (remixHandoff.status !== 'restoring') return;
    if (modelsLoadFailed || lorasLoadFailed) {
      setRemixHandoff({ ...remixHandoff, status: 'error', failure: 'catalog' });
      consumeRemixHandoff();
      return;
    }
    if (!modelsLoaded || !lorasLoaded) return;
    handleRemix(remixHandoff.record);
    setRemixHandoff(null);
    consumeRemixHandoff(remixHandoff.record);
  }, [remixHandoff, modelsLoaded, lorasLoaded, modelsLoadFailed, lorasLoadFailed, handleRemix, consumeRemixHandoff]);

  useEffect(() => {
    if (remixHandoffFilename) return;
    setRemixHandoff((current) => (
      current?.status === 'loading' || current?.status === 'restoring' ? null : current
    ));
  }, [remixHandoffFilename]);

  const retryRemixHandoff = useCallback(() => {
    const filename = remixHandoff?.filename;
    if (!filename) return;
    if (remixHandoff.failure === 'catalog') {
      if (modelsLoadFailed) modelCatalog.retry();
      if (lorasLoadFailed) loraCatalog.retry();
    }
    lookupRemixHandoff(filename);
  }, [remixHandoff, modelsLoadFailed, lorasLoadFailed, lookupRemixHandoff, modelCatalog.retry, loraCatalog.retry]);

  const dismissRemixHandoff = useCallback(() => {
    remixLookupSequenceRef.current += 1;
    setRemixHandoff(null);
    consumeRemixHandoff();
  }, [consumeRemixHandoff]);

  const testLora = availableLoras.find((lora) => lora.filename === loraHandoff?.filename);
  const loraHandoffPending = loraHandoff?.status === 'pending'
    || (!!loraFilenameFromUrl && loraFilenameFromUrl !== loraHandoff?.filename);
  const loraHandoffError = loraHandoff?.error || (loraHandoff?.status === 'resolved' && (
    !isLocalMode || remoteTargetActive || !currentModel || !testLora
    || !loraCompatKeysMatch(loraFamilyOf(testLora), currentCompatKey)
    || !selectedLoras.some((lora) => lora.filename === testLora.filename)
  ) ? 'LoRA Test needs the selected adapter and a compatible local model. Restore that selection or cancel this test.' : null);

  return {
    loraTest: {
      pending: loraHandoffPending,
      error: loraHandoffError,
      dismiss: dismissLoraHandoff,
    },
    remix: {
      state: remixHandoff,
      pending: remixHandoffPending,
      retry: retryRemixHandoff,
      dismiss: dismissRemixHandoff,
    },
  };
}
