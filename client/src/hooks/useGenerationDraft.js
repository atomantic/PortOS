/**
 * The unsent Image Gen / Video Gen form, kept in the browser so leaving the page or reloading
 * does not lose it: prompt, negative prompt and gallery pictures.
 *
 * Use when: A generate page seeds its form from `restored`, then hands `keep` the form on every
 * render. One draft per page. Each tab reads its own session copy first, so two open windows never
 * write over each other's text; a new tab starts from whichever window typed last.
 */

import { useCallback, useRef, useState } from 'react';
import {
  safeReadJsonSession, safeReadJsonStorage, safeRemoveStorage, safeWriteJsonSession, safeWriteJsonStorage,
} from '../lib/safeStorage.js';

// A link with any of these brings its own content, so the draft stays out of the form.
const HANDOFF_PARAMS = [
  'prompt', 'negativePrompt', 'remix', 'initImageFile', 'audioFilename', 'audioLeadSec', 'audioStartSec', 'audioLengthSec', 'mindRenderProposal', 'lora',
  'modelId', 'numFrames', 'fps', 'seed', 'steps', 'guidance', 'guidanceScale', 'quantize', 'tiling', 'disableAudio',
];

// These stay in the address after a handoff is applied. The draft returns to such an address only
// when it was typed there, so a reload keeps edits and a link to another shot starts clean.
const CONTEXT_PARAMS = [
  'sourceImageFile', 'film', 'filmDraft', 'filmShot', 'musicVideo', 'musicVideoShot', 'musicVideoSlot',
  'continuityKind', 'continuityProject', 'continuityShot', 'shotSec', 'width', 'height', 'w', 'h', 'mode',
];

const storageKey = (page) => `portos:generationDraft:${page}`;
const contextOf = (searchParams) => CONTEXT_PARAMS
  .filter((key) => searchParams.get(key) != null)
  .map((key) => `${key}=${searchParams.get(key)}`)
  .join('&');

const text = (value) => (typeof value === 'string' ? value : '');

function normalizeDraft(stored) {
  if (!stored || typeof stored !== 'object') return null;
  return {
    prompt: text(stored.prompt),
    negativePrompt: text(stored.negativePrompt),
    mode: text(stored.mode),
    sourceImage: text(stored.sourceImage),
    lastImage: text(stored.lastImage),
    referenceImages: Array.isArray(stored.referenceImages) ? stored.referenceImages.filter((name) => text(name)) : [],
    uploads: Number.isInteger(stored.uploads) && stored.uploads > 0 ? stored.uploads : 0,
    context: text(stored.context),
  };
}

// The comparable content of a form. An empty form is the same wherever it is.
function fingerprint(draft) {
  const { prompt, negativePrompt, sourceImage, lastImage, referenceImages, uploads, context } = draft;
  if (!prompt && !negativePrompt && !sourceImage && !lastImage && !referenceImages.length && !uploads) return '';
  return JSON.stringify([prompt, negativePrompt, sourceImage, lastImage, referenceImages, uploads, context]);
}

/** Whether the browser will keep a draft; without storage a handoff stays in the address. */
export function canKeepGenerationDraft() {
  const probe = 'portos:generationDraft:probe';
  const kept = safeWriteJsonStorage(probe, 1);
  safeRemoveStorage(probe);
  return kept;
}

function openDraft(page, searchParams, locationState) {
  const key = storageKey(page);
  const context = contextOf(searchParams);
  const handoff = HANDOFF_PARAMS.some((param) => searchParams.get(param) != null)
    || typeof locationState?.mediaPrompt === 'string'
    || Boolean(locationState?.mediaReferenceFiles?.length);
  const stored = normalizeDraft(safeReadJsonSession(key) ?? safeReadJsonStorage(key));
  const restored = !handoff && stored && fingerprint(stored) && (!context || stored.context === context)
    ? stored : null;
  return { key, restored, isHandoff: handoff || Boolean(context) };
}

export function useGenerationDraft(page, { searchParams, locationState }) {
  const [opened] = useState(() => openDraft(page, searchParams, locationState));
  const [dismissed, setDismissed] = useState(false);
  const { key, restored } = opened;
  // Nothing is written until the form differs from what it opened with, so a mount never
  // replaces the shared copy. Uploads cannot be restored, so the opened form has none.
  const writtenRef = useRef(restored ? fingerprint({ ...restored, uploads: 0, context: contextOf(searchParams) }) : '');
  const heldRef = useRef(restored ? JSON.stringify(restored) : null);
  const typedRef = useRef(false);

  const keep = (values) => {
    const draft = { ...values, context: contextOf(searchParams) };
    // A handoff without text (a Test link, a picture sent on its own) must not replace typed text.
    if (draft.prompt || draft.negativePrompt) typedRef.current = true;
    if (opened.isHandoff && !typedRef.current) return;
    const next = fingerprint(draft);
    if (next === writtenRef.current) return;
    writtenRef.current = next;
    heldRef.current = JSON.stringify(normalizeDraft(draft));
    safeWriteJsonSession(key, draft);
    safeWriteJsonStorage(key, draft);
  };

  const clear = useCallback(() => {
    setDismissed(true);
    writtenRef.current = '';
    // An empty session copy, not none: a reload of this tab must not fall back to another window's.
    safeWriteJsonSession(key, {});
    if (JSON.stringify(normalizeDraft(safeReadJsonStorage(key))) === heldRef.current) safeRemoveStorage(key);
  }, [key]);

  return {
    restored,
    keep,
    clear,
    notice: restored && !dismissed ? { uploads: restored.uploads } : null,
  };
}
