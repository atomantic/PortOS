/**
 * Owns Image Gen init/reference image state, EXIF orientation normalization,
 * blob URL lifecycle cleanup, gallery/file pick handlers, and remix input restoration.
 *
 * Use when: Image Gen form hooks that manage conditioning image inputs independently
 * from prompt/model catalogs and URL handoffs.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { clampImageDimensions } from '../../lib/imageGenResolutions';
import toast from '../ui/Toast';

export const REFERENCE_SLOT_COUNT = 16;
const EMPTY_REF_SLOT = { file: null, previewUrl: null, strength: 1.0 };

async function fetchImageFile(url, filename) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  return new File([blob], filename, { type: blob.type || 'image/png' });
}

// A render's sidecar names its inputs by basename: a gallery pick stays in the
// gallery, an upload was staged into image-refs. Resolves null when neither
// still holds the file.
async function fetchRenderInput(filename) {
  for (const dir of ['images', 'image-refs']) {
    const url = `/data/${dir}/${encodeURIComponent(filename)}`;
    const file = await fetchImageFile(url, filename).catch(() => null);
    if (file) return { file, url, inGallery: dir === 'images' };
  }
  return null;
}

const revokeIfBlob = (url) => {
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
};

async function normalizeImageOrientation(file) {
  const bitmap = await window.createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bitmap) return file;
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return file;
  const newName = file.name.replace(/\.[^.]+$/, '.png');
  return new File([blob], newName, { type: 'image/png' });
}

async function readImageDimensions(file) {
  const bitmap = await window.createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  const dimensions = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  return dimensions;
}

export function useImageGenInputs({ mountedRef, onApplyDimensions, onRequestI2iMode, onApplyGalleryRaw, restored = null }) {
  const [initImage, setInitImage] = useState(() => (restored?.sourceImage
    ? { source: 'gallery', file: null, name: restored.sourceImage, previewUrl: `/data/images/${restored.sourceImage}` }
    : { source: null, file: null, name: null, previewUrl: null }));
  const initImagePreviewRef = useRef(initImage.previewUrl);
  initImagePreviewRef.current = initImage.previewUrl;
  const initImageSourceRef = useRef(initImage.source);
  initImageSourceRef.current = initImage.source;
  const pickSeqRef = useRef({ init: 0, refs: [] });
  const [initImageStrength, setInitImageStrength] = useState(0.4);
  const [galleryPicker, setGalleryPicker] = useState(null);
  const [referenceImages, setReferenceImages] = useState(() => Array.from({ length: REFERENCE_SLOT_COUNT }, (_, slot) => (
    restored?.referenceImages[slot] ? { ...EMPTY_REF_SLOT, pendingGalleryName: restored.referenceImages[slot] } : { ...EMPTY_REF_SLOT }
  )));

  // Remix restores the render's init and reference images too, so the same
  // inputs can be re-run on another model. A render without inputs clears them.
  const restoreRemixInputs = useCallback(async (image) => {
    const initName = typeof image.initImageFilename === 'string' ? image.initImageFilename : null;
    const refNames = (Array.isArray(image.referenceImageFilenames) ? image.referenceImageFilenames : [])
      .filter((name) => typeof name === 'string' && name).slice(0, REFERENCE_SLOT_COUNT);
    const initPick = ++pickSeqRef.current.init;
    const refPicks = Array.from({ length: REFERENCE_SLOT_COUNT }, (_, index) => {
      pickSeqRef.current.refs[index] = (pickSeqRef.current.refs[index] ?? 0) + 1;
      return pickSeqRef.current.refs[index];
    });
    revokeIfBlob(initImagePreviewRef.current);
    setInitImage({ source: null, file: null, name: null, previewUrl: null });
    setReferenceImages((previous) => {
      previous.forEach((slot) => revokeIfBlob(slot.previewUrl));
      return previous.map(() => ({ ...EMPTY_REF_SLOT }));
    });
    if (!initName && !refNames.length) return;
    const [initInput, ...refInputs] = await Promise.all([initName ? fetchRenderInput(initName) : null, ...refNames.map(fetchRenderInput)]);
    if (!mountedRef.current) return;
    const missing = [initName && !initInput ? initName : null, ...refNames.filter((_, index) => !refInputs[index])].filter(Boolean);
    if (missing.length) toast.error(`Could not restore ${missing.length === 1 ? 'input image' : 'input images'}: ${missing.join(', ')}`);
    if (initInput && initPick === pickSeqRef.current.init) {
      setInitImage(initInput.inGallery
        ? { source: 'gallery', file: null, name: initName, previewUrl: initInput.url }
        : { source: 'upload', file: initInput.file, name: initName, previewUrl: initInput.url });
      if (typeof image.initImageStrength === 'number') setInitImageStrength(image.initImageStrength);
      onRequestI2iMode();
    }
    const strengths = Array.isArray(image.referenceImageStrengths) ? image.referenceImageStrengths : [];
    const restoredRefs = refInputs.map((input, index) => (input
      ? {
        file: input.file, previewUrl: input.url, strength: typeof strengths[index] === 'number' ? strengths[index] : 1.0,
        ...(input.inGallery ? { galleryName: refNames[index] } : {}),
      }
      : null)).filter(Boolean);
    setReferenceImages((previous) => previous.map((slot, index) => (
      index < restoredRefs.length && refPicks[index] === pickSeqRef.current.refs[index] ? restoredRefs[index] : slot
    )));
  }, [mountedRef, onRequestI2iMode]);

  const handlePickInitImage = async (event) => {
    const raw = event.target.files?.[0];
    if (!raw) return;
    const myPick = ++pickSeqRef.current.init;
    const file = await normalizeImageOrientation(raw);
    if (!mountedRef.current) return;
    if (myPick !== pickSeqRef.current.init) return;
    revokeIfBlob(initImagePreviewRef.current);
    setInitImage({ source: 'upload', file, name: file.name, previewUrl: URL.createObjectURL(file) });
    const dimensions = await readImageDimensions(file);
    if (myPick !== pickSeqRef.current.init) return;
    const clamped = dimensions && clampImageDimensions(dimensions.width, dimensions.height);
    if (clamped) onApplyDimensions(clamped.width, clamped.height);
  };

  const handleClearInitImage = () => {
    pickSeqRef.current.init += 1;
    revokeIfBlob(initImage.previewUrl);
    setInitImage({ source: null, file: null, name: null, previewUrl: null });
  };

  const handlePickGalleryInitImage = (item) => {
    if (!item?.filename) return;
    pickSeqRef.current.init += 1;
    if (item.raw) onApplyGalleryRaw(item.raw);
    revokeIfBlob(initImage.previewUrl);
    setInitImage({ source: 'gallery', file: null, name: item.filename, previewUrl: item.previewUrl || `/data/images/${item.filename}` });
  };

  const handlePickReferenceImage = async (slotIndex, event) => {
    const raw = event.target.files?.[0];
    if (!raw) return;
    const sequences = pickSeqRef.current.refs;
    const myPick = sequences[slotIndex] = (sequences[slotIndex] ?? 0) + 1;
    const file = await normalizeImageOrientation(raw);
    if (!mountedRef.current) return;
    if (myPick !== pickSeqRef.current.refs[slotIndex]) return;
    const previewUrl = URL.createObjectURL(file);
    setReferenceImages((previous) => {
      const next = [...previous];
      revokeIfBlob(next[slotIndex]?.previewUrl);
      next[slotIndex] = { file, previewUrl, strength: next[slotIndex]?.strength ?? 1.0 };
      return next;
    });
  };

  const handleClearReferenceImage = (slotIndex) => {
    pickSeqRef.current.refs[slotIndex] = (pickSeqRef.current.refs[slotIndex] ?? 0) + 1;
    setReferenceImages((previous) => {
      const next = [...previous];
      revokeIfBlob(next[slotIndex]?.previewUrl);
      next[slotIndex] = { ...EMPTY_REF_SLOT };
      return next;
    });
  };

  const clearReferenceImages = () => {
    referenceImages.forEach((_, index) => handleClearReferenceImage(index));
  };

  const handleReferenceStrengthChange = (slotIndex, strength) => {
    setReferenceImages((previous) => {
      const next = [...previous];
      next[slotIndex] = { ...next[slotIndex], strength };
      return next;
    });
  };

  const handlePickGalleryReferenceImage = async (slotIndex, item) => {
    if (!item?.filename) return;
    const sequences = pickSeqRef.current.refs;
    const myPick = sequences[slotIndex] = (sequences[slotIndex] ?? 0) + 1;
    const isCurrent = () => mountedRef.current && myPick === pickSeqRef.current.refs[slotIndex];
    const file = await fetchImageFile(`/data/images/${encodeURIComponent(item.filename)}`, item.filename).catch((error) => {
      if (!isCurrent()) return null;
      toast.error(`Failed to load reference image: ${error.message}`);
      // A restored name whose picture is gone must not be kept again.
      setReferenceImages((previous) => previous.map((slot, index) => (
        index === slotIndex && slot.pendingGalleryName ? { ...EMPTY_REF_SLOT } : slot
      )));
      return null;
    });
    if (!file || !isCurrent()) return;
    setReferenceImages((previous) => {
      const next = [...previous];
      revokeIfBlob(next[slotIndex]?.previewUrl);
      next[slotIndex] = {
        file, previewUrl: item.previewUrl || `/data/images/${item.filename}`, strength: next[slotIndex]?.strength ?? 1.0,
        galleryName: item.filename,
      };
      return next;
    });
  };

  const handleGallerySelect = (item) => {
    if (galleryPicker?.kind === 'reference') handlePickGalleryReferenceImage(galleryPicker.slot, item);
    else handlePickGalleryInitImage(item);
  };

  const setGalleryInitImage = useCallback((filename) => {
    pickSeqRef.current.init += 1;
    revokeIfBlob(initImagePreviewRef.current);
    setInitImage({ source: 'gallery', file: null, name: filename, previewUrl: `/data/images/${filename}` });
    setInitImageStrength(0.4);
  }, []);

  const restoreUrlInitImage = useCallback((filename) => {
    if (!filename || initImageSourceRef.current != null) return;
    pickSeqRef.current.init += 1;
    setInitImage({ source: 'gallery', file: null, name: filename, previewUrl: `/data/images/${filename}` });
    onRequestI2iMode();
  }, [onRequestI2iMode]);

  // Preload gallery images into the reference slots, in order (a Film shot hands over its cast's sheets).
  const restoreReferenceImages = (filenames) => {
    filenames.slice(0, REFERENCE_SLOT_COUNT).forEach((filename, slot) => handlePickGalleryReferenceImage(slot, { filename }));
  };

  // A restored draft holds gallery names; fetch their files as a fresh pick would.
  useEffect(() => {
    if (restored?.sourceImage) onRequestI2iMode();
    if (restored?.referenceImages.length) restoreReferenceImages(restored.referenceImages);
  }, []);

  const previewUrlsRef = useRef({ init: null, refs: [] });
  useEffect(() => {
    previewUrlsRef.current = {
      init: initImage.previewUrl,
      refs: referenceImages.map((slot) => slot.previewUrl),
    };
  });
  useEffect(() => () => {
    const { init, refs } = previewUrlsRef.current;
    revokeIfBlob(init);
    for (const url of refs) revokeIfBlob(url);
  }, []);

  return {
    initImage,
    initImageStrength,
    setInitImageStrength,
    galleryPicker,
    setGalleryPicker,
    referenceImages,
    handlePickInitImage,
    handleClearInitImage,
    handlePickReferenceImage,
    handleClearReferenceImage,
    clearReferenceImages,
    handleReferenceStrengthChange,
    handleGallerySelect,
    restoreRemixInputs,
    setGalleryInitImage,
    restoreUrlInitImage,
    restoreReferenceImages,
  };
}
