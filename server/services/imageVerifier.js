/**
 * imageVerifier.js — Verification engine, profile store, and sidecar integration
 * for image quality assurance and defect detection in PortOS.
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { resolveGalleryImage } from '../lib/pathSafety.js';
import { assertGalleryFilename } from './imageGen/local.js';
import { getSettings } from './settings.js';
import { editImageSidecar, readImageSidecar } from './imageGen/sidecarStore.js';
import { runCancellablePrompt } from './cancellablePrompt.js';
import { canReviewImages, isCodexVisionReviewer } from '../lib/image/imageReviewProviders.js';
import { applyModelAccess } from '../lib/aiToolkit/internal/modelAccess.js';
import { isOllamaBackedProvider } from '../lib/aiToolkit/internal/ollamaBacked.js';
import {
  DEFAULT_VERIFICATION_PROFILES,
  verificationProfileSchema,
  buildMultiAspectVerificationPrompt,
  buildBatchDefectConfirmationPrompt,
  parseVerificationResponse,
  parseBatchConfirmationResponse,
} from '../lib/image/imageVerification.js';

export const isAdvisoryVisionReviewer = isOllamaBackedProvider;
export const imageVerifierEvents = new EventEmitter();

/**
 * Returns the current Image Verifier settings.
 */
export async function getVerifierSettings() {
  const settings = await getSettings();
  const iv = settings.imageVerification || {};
  return {
    enabledForGeneration: Boolean(iv.enabledForGeneration),
    enabledForImport: Boolean(iv.enabledForImport),
    defaultProfileId: iv.defaultProfileId || 'strict_anatomy',
    maxRerolls: Number.isFinite(iv.maxRerolls) ? Math.max(0, Math.min(5, iv.maxRerolls)) : 2,
    reviewer: iv.reviewer || null,
    customProfiles: Array.isArray(iv.customProfiles) ? iv.customProfiles : [],
  };
}

/**
 * Lists all available verification profiles (built-in + user custom).
 */
export async function getVerificationProfiles() {
  const settings = await getVerifierSettings();
  const profiles = { ...DEFAULT_VERIFICATION_PROFILES };
  for (const custom of settings.customProfiles) {
    if (custom?.id) {
      profiles[custom.id] = custom;
    }
  }
  return profiles;
}

/**
 * Gets a single verification profile by id.
 */
export async function getVerificationProfile(id) {
  const profiles = await getVerificationProfiles();
  return profiles[id] || DEFAULT_VERIFICATION_PROFILES[id] || DEFAULT_VERIFICATION_PROFILES.strict_anatomy;
}

// The old pickers offered these as aliases. Resolve them only against configured
// catalog entries. Real model IDs (including Kimi and Sonnet) require an exact match.
const LEGACY_MODEL_ALIASES = new Map([
  ['argon', /argon/i],
  ['gemini-4-argon', /argon/i],
  ['qwen', /qwen.*(?:27[bg]|3\.8)/i],
  ['qwen-27b', /qwen.*(?:27[bg]|3\.8)/i],
  ['qwen-27g', /qwen.*(?:27[bg]|3\.8)/i],
]);

async function reviewerCatalog(provider) {
  if (isCodexVisionReviewer(provider)) {
    const { peekCodexModelCatalog } = await import('./codexAppServer.js');
    const { models, error } = peekCodexModelCatalog();
    if (!error && Array.isArray(models)) return models.map(({ id }) => id);
  }
  const { models, defaultModel } = applyModelAccess(provider);
  return [...(models || []), ...(defaultModel ? [defaultModel] : [])];
}

async function resolveVisionReviewer(reviewerInput) {
  const { providerId, model: requestedModel } = typeof reviewerInput === 'string'
    ? { model: reviewerInput }
    : reviewerInput || {};
  const model = !providerId && requestedModel === 'auto' ? undefined : requestedModel;
  const { listProviders, getProviderById } = await import('./provider/providers.js');
  const { resolveEffectiveModel } = await import('./promptRunner.js');
  const eligible = (provider) => provider && provider.enabled !== false && canReviewImages(provider);
  const unavailable = () => new ServerError(
    'The selected vision reviewer or model is unavailable. Choose an enabled provider and a configured vision model.',
    { status: 422, code: 'VISION_REVIEWER_UNAVAILABLE' },
  );
  const resolvePinned = async (id, pinnedModel) => {
    const provider = await getProviderById(id);
    if (!eligible(provider) || provider.id !== id) throw unavailable();
    const selectedModel = resolveEffectiveModel(provider, pinnedModel);
    if (pinnedModel && (selectedModel !== pinnedModel || !(await reviewerCatalog(provider)).includes(pinnedModel))) throw unavailable();
    return { provider, model: selectedModel };
  };

  if (providerId) return resolvePinned(providerId, model);
  if (!model) {
    // Keep the automatic reviewer preference, including local model selection.
    const { resolvePlateReviewer } = await import('./musicVideo/plateReview.js');
    return resolvePlateReviewer({}).catch(async (error) => {
      if (error.code === 'VISION_MODEL_UNSUPPORTED') throw error;
      const provider = (await listProviders()).find(eligible);
      if (!provider) throw error;
      return resolvePinned(provider.id);
    });
  }

  const providers = (await listProviders()).filter(eligible);
  const catalogs = await Promise.all(providers.map(reviewerCatalog));
  const matches = (pick) => providers.flatMap((provider, index) => {
    const id = pick(catalogs[index]);
    return id && resolveEffectiveModel(provider, id) === id ? [{ provider, model: id }] : [];
  });
  const exact = matches((catalog) => catalog.find((id) => id === model));
  const alias = LEGACY_MODEL_ALIASES.get(model);
  const candidates = !exact.length && alias ? matches((catalog) => catalog.find((id) => alias.test(id))) : exact;
  if (candidates.length !== 1) throw unavailable();
  return resolvePinned(candidates[0].provider.id, candidates[0].model);
}

/**
 * Core image verification function.
 * Evaluates an image file (generated or imported) against a verification profile.
 */
export async function verifyImage({
  filename,
  imagePath,
  profile: profileInput,
  profileId,
  prompt,
  reviewer: reviewerInput,
  isImport = false,
  source = 'image-verifier',
  beforeExecute,
  signal,
}) {
  signal?.throwIfAborted();
  const settings = await getVerifierSettings();
  const profile = profileInput
    ? verificationProfileSchema.parse(profileInput)
    : await getVerificationProfile(profileId || settings.defaultProfileId);

  // Use the same gallery basename for the image and both sidecar spellings.
  const galleryFilename = filename ? basename(filename) : null;
  const resolvedPath = imagePath || (galleryFilename ? resolveGalleryImage(galleryFilename) : null);
  if (!resolvedPath || !existsSync(resolvedPath)) {
    throw new ServerError(`Image file not found: ${filename || imagePath}`, { status: 404, code: 'IMAGE_NOT_FOUND' });
  }

  let generationPrompt = prompt;
  if (generationPrompt === undefined && galleryFilename) {
    const { metadata } = await readImageSidecar(galleryFilename);
    if (typeof metadata?.prompt === 'string') generationPrompt = metadata.prompt;
  }
  const reviewer = await resolveVisionReviewer(reviewerInput || profile.reviewer || settings.reviewer);
  const { runPromptThroughProvider, assertVisionRunUsedImages } = await import('./promptRunner.js');

  const provider = { ...reviewer.provider, thinking: false };
  // Gateway credentials can be non-enumerable on the resolved provider.
  if (reviewer.provider.apiKey && !provider.apiKey) {
    Object.defineProperty(provider, 'apiKey', { value: reviewer.provider.apiKey });
  }
  const runVision = async (reviewPrompt, reviewSource) => {
    const result = await runCancellablePrompt(runPromptThroughProvider, {
      provider,
      model: reviewer.model,
      prompt: reviewPrompt,
      screenshots: [resolvedPath],
      source: reviewSource,
      timeout: Math.min(reviewer.provider.timeout || 120000, 120000),
      toolFree: true,
      allowFallback: false,
      beforeExecute,
    }, signal);
    assertVisionRunUsedImages(result, reviewer.provider);
    return result;
  };

  // Pass 1: Multi-Aspect Scan
  const pass1Prompt = buildMultiAspectVerificationPrompt({ profile, prompt: generationPrompt, isImport });
  const result1 = await runVision(pass1Prompt, source);
  const parsed = parseVerificationResponse(result1.text);

  // Pass 2: Skeptical Defect Confirmation
  if (parsed.defects.length > 0) {
    const pass2Prompt = buildBatchDefectConfirmationPrompt({ defects: parsed.defects, prompt: generationPrompt });
    const result2 = await runVision(pass2Prompt, `${source}-confirmation`).catch(() => null);
    signal?.throwIfAborted();

    if (result2) {
      const { verdicts } = parseBatchConfirmationResponse(result2.text, parsed.defects.length);
      const byIndex = new Map(verdicts.map((verdict) => [verdict.index, verdict]));
      const claims = parsed.defects;

      // The first pass emits failed checks as claims in order, then appends any hand-only claim.
      let claimIndex = 0;
      parsed.checks = parsed.checks.map((check) => {
        if (check.status !== 'fail') return check;
        const index = claimIndex++;
        if (byIndex.get(index)?.confirmed) return check;
        return { ...check, status: 'unverified', note: `Unconfirmed defect claim: ${check.note || claims[index].claim}` };
      });
      parsed.defects = claims.flatMap((defect, index) => {
        const verdict = byIndex.get(index);
        return verdict?.confirmed ? [{
          ...defect,
          confirmationNote: verdict.note,
          region: verdict.region || defect.region,
        }] : [];
      });
    } else if (isAdvisoryVisionReviewer(reviewer.provider)) {
      // Keep first-pass checks but drop advisory defects when the confirmation run fails.
      parsed.defects = [];
    }

    const hasRemainingCritical = parsed.checks.some((c) => c.status === 'fail' && c.severity === 'critical')
      || parsed.defects.some((d) => d.severity === 'critical');
    parsed.overallVerdict = hasRemainingCritical ? 'fail' : 'pass';
  }

  const verificationRecord = {
    verdict: parsed.overallVerdict,
    verifiedAt: new Date().toISOString(),
    profileId: profile.id,
    profileName: profile.name,
    summary: parsed.summary,
    defects: parsed.defects,
    hands: parsed.hands,
    checks: parsed.checks,
    reviewer: {
      providerId: reviewer.provider.id,
      model: result1.model || reviewer.model,
    },
  };

  // Persist to sidecar if filename is provided
  if (galleryFilename) {
    await editImageSidecar(galleryFilename, (meta) => {
      if (signal?.aborted) return null;
      meta.verification = verificationRecord;
      return meta;
    }).catch((err) => console.error(`⚠️ Failed to update image sidecar verification for ${filename}:`, err.message));
  }

  signal?.throwIfAborted();
  imageVerifierEvents.emit('verified', { filename: galleryFilename || filename, verification: verificationRecord });
  return verificationRecord;
}

/**
 * Async fire-and-forget verifier for imports and background tasks.
 */
export function verifyImageAsync(filename, options = {}) {
  setImmediate(async () => {
    try {
      await verifyImage({ filename, isImport: true, ...options });
    } catch (err) {
      console.warn(`🔍 Async verification failed for ${filename}: ${err.message}`);
    }
  });
}

/**
 * Manual operator override for false positives or force-pass actions.
 */
export async function overrideVerification({ filename, verdict, notes = '', operator = 'operator' }) {
  assertGalleryFilename(filename);
  let updated = null;
  await editImageSidecar(filename, (meta) => {
    const previous = meta.verification || {};
    updated = {
      ...previous,
      verdict,
      overridden: true,
      overriddenAt: new Date().toISOString(),
      operator,
      overrideNotes: notes,
    };
    meta.verification = updated;
    return meta;
  });

  imageVerifierEvents.emit('verified', { filename, verification: updated });
  return updated;
}
