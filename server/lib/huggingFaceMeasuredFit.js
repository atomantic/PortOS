/** Reconcile measured local model fit with the catalog estimate. */

import { reconcileFit } from './localModelAssessment.js'
import { installIdInstalled, lmStudioParts, normalizeText } from './huggingFaceScoring.js';

// Does a stored measurement describe THIS installable variant?
//
// Ollama: the install id carries the quant in its tag, so the same normalization
// `installed` uses is exactly right.
//
// LM Studio: the id is repo-level and the quant lives beside it on the record
// (`quantization`). Both must agree — including "both absent". A record written
// before `quantization` was captured therefore matches only a quant-less
// variant, which is the honest answer: it cannot say which build it measured.
function measurementMatches(backend, installId, measuredId, measurement) {
  if (backend === 'ollama') return installIdInstalled(backend, installId, [measuredId])
  const variant = lmStudioParts(installId)
  const stored = lmStudioParts(measuredId)
  if (variant.base !== stored.base) return false
  const storedQuant = stored.quant || normalizeText(measurement?.quantization).toLowerCase()
  return variant.quant === storedQuant
}

/**
 * Fold MEASURED evidence into the estimated fit badge.
 *
 * `classifyFit` above answers from file size alone: weight bytes × 1.2 against a
 * usable-memory budget. It never runs the model, so it cannot see a build that
 * loads and then thrashes, nor one the backend refuses outright. Once an
 * assessment exists for a model (`services/localModelAssessmentStore.js`) the
 * measurement is the better answer, and where the two DISAGREE is the most
 * useful thing this data can say — so both are kept on the variant.
 *
 * Matching shares `installIdInstalled`'s normalization for Ollama (casing and a
 * trailing `:latest`), but is STRICTER about quantization than the installed
 * flag is. `installIdInstalled` deliberately treats a quant-less id as matching
 * any quant — right for "is this repo installed", wrong here: an LM Studio
 * measurement is stored against a repo-level id, so a loose match would stamp
 * one quant's measured verdict onto every quant of the repo. A measurement
 * therefore only lands on a variant whose quant it actually names.
 *
 * Mutates in place (the catalog builders already do) and returns `models`.
 *
 * @param {Array<object>} models catalog/search results
 * @param {{ backend: string, measured?: Record<string, object> }} options
 *   `measured` comes from `getMeasuredFits(backend)`; `{}` means nothing has been
 *   measured, which leaves every estimate exactly as it was.
 */
export function applyMeasuredFit(models, { backend, measured } = {}) {
  const list = Array.isArray(models) ? models : []
  const measuredIds = measured ? Object.keys(measured) : []
  if (!measuredIds.length) return list
  const measurementFor = (installId) => {
    if (!installId) return null
    const hit = measuredIds.find((id) => measurementMatches(backend, installId, id, measured[id]))
    return hit ? measured[hit] : null
  }
  for (const model of list) {
    // Audio/music entries install into the shared audio registry, not a local
    // LLM backend, so a chat-model measurement can never describe them.
    if (model?.category === 'audio') continue
    const variants = Array.isArray(model?.variants) ? model.variants : []
    for (const variant of variants) {
      Object.assign(variant, reconcileFit(variant.fit, measurementFor(variant.installId)))
    }
    // Entries with no variant list (curated results without `?variants=1`) carry
    // no estimated fit at all — a measurement is then the ONLY thing that can
    // say anything, so surface it rather than leaving the card blank.
    if (!variants.length) Object.assign(model, reconcileFit(model?.fit ?? null, measurementFor(model?.id)))
  }
  return list
}
