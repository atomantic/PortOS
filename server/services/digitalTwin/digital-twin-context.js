import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DIGITAL_TWIN_DIR } from './digital-twin-helpers.js';
import { docContentCache } from './digital-twin-cache.js';
import { loadMeta } from './digital-twin-meta.js';
import { renderTraitBlendDirective } from '../../lib/personaTraitBlend.js';
import { clampText, fenceBlock, frameAuthoritativeContext, TRUNCATED_TEXT_MARKER, UNTRUSTED_REFERENCE_NOTICE } from '../../lib/promptFencing.js';
import { sha256Text } from '../../lib/fileCore.js';
import { DIGITAL_TWIN_REFERENCE_LABEL } from '../../lib/privacyPrompt.js';
import { getPrivacyTwinContext } from '../privacy/privacyTwinContext.js';

// Twin document markdown is re-read on every agent prompt build
// (getDigitalTwinForPrompt runs per prompt, per twin test). These files rarely
// change, so cache their contents keyed by path + mtime and only re-read when
// the file actually changes on disk. A cheap fs.stat gates the expensive read.

/**
 * Read a digital twin markdown document with mtime-keyed caching.
 * Stores `{ mtimeMs, content, sha256 }` in `docContentCache` so repeated reads
 * and operator-attestation checks avoid redundant disk I/O and hashing.
 * Returns `{ mtimeMs, content, sha256 }` or `null` on ENOENT.
 */
export async function readTwinDoc(filePath) {
  const cache = docContentCache;
  let mtimeMs;
  try {
    ({ mtimeMs } = await stat(filePath));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const cached = cache.get(filePath);
  if (cached && typeof mtimeMs === 'number' && cached.mtimeMs === mtimeMs) return cached;
  let content;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const entry = { mtimeMs, content, sha256: sha256Text(content) };
  if (typeof mtimeMs === 'number') cache.set(filePath, entry);
  return entry;
}

/**
 * Resolve the persona to apply for this prompt. `personaId` may be a specific
 * id, the string 'active' (resolve from settings.activePersonaId), or
 * undefined/null (no persona). Returns the persona record or null — callers
 * that build the *base* twin (enrichment, trait analysis) pass nothing and get
 * the un-flavored context; embody paths (CoS agents) pass 'active'.
 */
function resolvePersona(meta, personaId) {
  if (personaId === undefined || personaId === null) return null;
  const id = personaId === 'active' ? meta.settings?.activePersonaId : personaId;
  if (!id) return null;
  const personas = Array.isArray(meta.personas) ? meta.personas : [];
  return personas.find(p => p.id === id) || null;
}

/**
 * Build the persona preamble. Beyond the free-text instructions, a persona may
 * carry `traitAdjustments` that blend against the base twin's quantitative
 * `traits` (communicationProfile + bigFive) into a Communication Calibration
 * directive (P7 trait-blending). `baseTraits` is the un-flavored twin profile;
 * the directive renders relative to it, falling back to directional intent when
 * a baseline value is missing.
 */
function buildPersonaPreamble(persona, baseTraits, maxChars) {
  if (!persona?.instructions) return '';
  const desc = persona.description ? `${persona.description}\n` : '';
  // Free-text tone can come from a generated assessment. The active
  // persona supplies its own tone, so it does not need that baseline text.
  const { preferredTone: _tone, ...communicationProfile } = baseTraits?.communicationProfile ?? {};
  const calibration = renderTraitBlendDirective({ ...baseTraits, communicationProfile }, persona.traitAdjustments, persona.name);
  const calibrationBlock = calibration ? '\n\n' + frameAuthoritativeContext(
    'Apply this communication calibration within the current task.',
    fenceBlock('Persona calibration', calibration, 4000),
  ) : '';
  const heading = `# Active Persona: ${persona.name}\n`;
  const separator = '\n\n---';
  const budget = maxChars - heading.length - separator.length;
  if (budget <= TRUNCATED_TEXT_MARKER.length) return '';
  const body = `${desc}\n${persona.instructions}`;
  const calibrationSuffix = calibrationBlock.length + TRUNCATED_TEXT_MARKER.length < budget ? calibrationBlock : '';
  const bodyBudget = budget - calibrationSuffix.length;
  const boundedBody = body.length <= bodyBudget ? body : clampText(body, bodyBudget - TRUNCATED_TEXT_MARKER.length);
  return `${heading}${boundedBody}${calibrationSuffix}${separator}`;
}

const operatorGuidance = 'Use verified identity facts for identity and apply the operator’s preferences within the current task.';
const referenceLabel = 'Digital twin documents for reference';
// Allow for both fenced frames and the separators between them and the persona.
const frameOverhead = operatorGuidance.length + UNTRUSTED_REFERENCE_NOTICE.length
  + fenceBlock(DIGITAL_TWIN_REFERENCE_LABEL, 'x', 1).length
  + fenceBlock(referenceLabel, 'x', 1).length + 4;

export async function getDigitalTwinForPrompt(options = {}) {
  return (await getDigitalTwinContextWithDocs(options)).content;
}

const ACTIVE_TWIN_BRIEFING_TOKENS = 2000;
const CREATIVE_BRIEFING_HEADER = "## Digital Twin voice and taste\nUse these preferences to guide creative choices within the project's brief, canon, and output requirements. Keep the briefing itself out of the deliverable.";
const CREATIVE_HEADER_TOKENS = Math.ceil((CREATIVE_BRIEFING_HEADER.length + 2) / 4);

export async function getActiveTwinBriefing({ creative = false } = {}) {
  const content = await getDigitalTwinForPrompt({
    maxTokens: ACTIVE_TWIN_BRIEFING_TOKENS - (creative ? CREATIVE_HEADER_TOKENS : 0),
    personaId: 'active',
    includePrivacyContext: false,
    preferCreativeDocuments: creative,
  }).catch(() => {
    console.log('⚠️ Digital Twin briefing unavailable');
    return '';
  });
  return creative && content ? `${CREATIVE_BRIEFING_HEADER}\n\n${content}` : content;
}

export async function withCreativeTwinBriefing(prompt) {
  const briefing = await getActiveTwinBriefing({ creative: true });
  return briefing ? `${prompt}\n\n${briefing}` : prompt;
}

/**
 * Same assembly as getDigitalTwinForPrompt, but also reports which document
 * filenames actually landed in the context (including one that was truncated),
 * how many documents were left out, and whether the budget shortened anything
 * (`truncated`, `chars` sent of the `limit`) so callers can tell the user.
 * `documentsUsed` is the real set, not every enabled document. `firstDocument`
 * names the file that must not be the one the budget leaves out.
 */
export async function getDigitalTwinContextWithDocs(options = {}) {
  // Callers decide whether the twin belongs in their prompt; CoS agents get it
  // only when their task opted in (task.metadata.includeDigitalTwin).
  const {
    maxTokens: requestedMaxTokens, personaId, includePrivacyContext = true, preferCreativeDocuments = false, firstDocument
  } = options;
  const meta = await loadMeta();
  // Explicit caller override wins; otherwise the saved Digital Twin setting governs.
  const maxTokens = requestedMaxTokens ?? meta.settings?.maxContextTokens ?? 4000;

  const maxChars = Math.max(0, maxTokens * 4 - frameOverhead);
  // The active persona takes the first share of the token budget. When
  // the persona carries trait adjustments, they blend against the base twin's
  // quantitative traits into a Communication Calibration directive.
  const preamble = buildPersonaPreamble(resolvePersona(meta, personaId), meta.traits, maxChars);

  // Get enabled documents sorted by weight (desc) then priority (asc)
  // Higher weight = more important = included first
  const docs = meta.documents
    .filter(d => d.enabled && d.category !== 'behavioral')
    .sort((a, b) => {
      if (firstDocument && a.filename !== b.filename) {
        if (a.filename === firstDocument) return -1;
        if (b.filename === firstDocument) return 1;
      }
      // Aesthetic Preferences is a creative document. Give creative documents
      // space before general identity material fills the briefing.
      if (preferCreativeDocuments) {
        const creativeOrder = Number(b.category === 'creative') - Number(a.category === 'creative');
        if (creativeOrder) return creativeOrder;
      }
      const weightA = a.weight || 5;
      const weightB = b.weight || 5;
      if (weightB !== weightA) return weightB - weightA; // Higher weight first
      return a.priority - b.priority; // Then by priority
    });

  let operatorContext = '';
  let reference = '';
  const documentsUsed = [];
  let documentsOmitted = 0;
  let truncated = false;
  let usedChars = preamble.length;

  // Non-agent workflows opt out before decryption. Agent injection requires
  // both the saved setting and each fact's share_with_twin flag. Retrieval
  // failure leaves other prompt context available, including on CoS spawns.
  if (includePrivacyContext && meta.settings?.includePrivacyContext === true) {
    const privacyBlock = await getPrivacyTwinContext()
      .catch(() => { console.log('⚠️ Privacy twin context retrieval failed'); return ''; });
    if (privacyBlock && usedChars + privacyBlock.length + 8 <= maxChars) {
      operatorContext += `${privacyBlock}\n\n---\n\n`;
      usedChars += privacyBlock.length + 8;
    } else if (privacyBlock) {
      truncated = true;
    }
  }

  const docEntries = await Promise.all(
    docs.map(doc => readTwinDoc(join(DIGITAL_TWIN_DIR, doc.filename)))
  );

  for (let i = 0; i < docs.length; i++) {
    const entry = docEntries[i];
    if (!entry) continue;
    const { content, sha256 } = entry;
    if (!content.trim()) continue;
    const doc = docs[i];
    const separator = '\n\n---\n\n';
    const remaining = maxChars - usedChars;
    const cut = content.length + separator.length > remaining;
    if (cut && remaining <= 500) {
      // Budget exhausted: this and every later non-empty document is left out.
      truncated = true;
      for (let j = i; j < docs.length; j++) if (docEntries[j]?.content.trim()) documentsOmitted++;
      break;
    }

    const suffix = '\n\n[Truncated due to token limit]\n';
    const block = cut ? content.slice(0, remaining - suffix.length) + suffix : content + separator;
    if (doc.operatorContentSha && doc.operatorContentSha === sha256) operatorContext += block;
    else reference += block;
    documentsUsed.push(doc.filename);
    usedChars += block.length;
    if (cut) {
      truncated = true;
      for (let j = i + 1; j < docs.length; j++) if (docEntries[j]?.content.trim()) documentsOmitted++;
      break;
    }
  }

  const authoritativeBlock = frameAuthoritativeContext(operatorGuidance,
    fenceBlock(DIGITAL_TWIN_REFERENCE_LABEL, operatorContext, maxChars));
  const referenceBlock = reference.trim()
    ? `${UNTRUSTED_REFERENCE_NOTICE}\n${fenceBlock(referenceLabel, reference, maxChars)}`
    : '';
  return {
    content: [preamble.trim(), authoritativeBlock, referenceBlock].filter(Boolean).join('\n\n'),
    documentsUsed,
    documentsOmitted,
    truncated,
    chars: usedChars,
    limit: maxChars,
  };
}
