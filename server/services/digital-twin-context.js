import { readFile, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { DIGITAL_TWIN_DIR } from './digital-twin-helpers.js';
import { docContentCache } from './digital-twin-cache.js';
import { loadMeta } from './digital-twin-meta.js';
import { renderTraitBlendDirective } from '../lib/personaTraitBlend.js';
import { fenceBlock, frameAuthoritativeContext, UNTRUSTED_REFERENCE_NOTICE } from '../lib/promptFencing.js';
import { sha256Text } from '../lib/fileCore.js';
import { DIGITAL_TWIN_REFERENCE_LABEL } from '../lib/privacyPrompt.js';
import { getPrivacyTwinContext } from './privacyTwinContext.js';

// Twin document markdown is re-read on every agent prompt build
// (getDigitalTwinForPrompt runs per prompt, per twin test). These files rarely
// change, so cache their contents keyed by path + mtime and only re-read when
// the file actually changes on disk. A cheap fs.stat gates the expensive read.

async function readTwinDoc(filePath) {
  const cache = docContentCache;
  const { mtimeMs } = await stat(filePath);
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.content;
  const content = await readFile(filePath, 'utf-8');
  cache.set(filePath, { mtimeMs, content });
  return content;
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
function buildPersonaPreamble(persona, baseTraits) {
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
  return `# Active Persona: ${persona.name}\n${desc}\n${persona.instructions}${calibrationBlock}\n\n---\n\n`;
}

export async function getDigitalTwinForPrompt(options = {}) {
  return (await getDigitalTwinContextWithDocs(options)).content;
}

/**
 * Same assembly as getDigitalTwinForPrompt, but also reports which document
 * filenames actually landed in the context (including one that was truncated).
 * Feedback attribution (`documentsUsed`) depends on this being the real set,
 * not every enabled document.
 */
export async function getDigitalTwinContextWithDocs(options = {}) {
  // respectAutoInject: the autoInjectToCoS setting gates CoS agent injection
  // only. User-triggered twin workflows (test suites, dynamic test generation,
  // enrichment) pass false so they keep seeing the twin when it is unchecked.
  const {
    maxTokens: requestedMaxTokens, personaId, respectAutoInject = true, includePrivacyContext = true
  } = options;
  const meta = await loadMeta();
  // Explicit caller override wins; otherwise the saved Digital Twin setting governs.
  const maxTokens = requestedMaxTokens ?? meta.settings?.maxContextTokens ?? 4000;

  if (respectAutoInject && !meta.settings.autoInjectToCoS) {
    return { content: '', documentsUsed: [] };
  }

  // A persona's instructions are always included (they're the active directive)
  // and prepended before the documents, counting toward the token budget. When
  // the persona carries trait adjustments, they blend against the base twin's
  // quantitative traits into a Communication Calibration directive.
  const preamble = buildPersonaPreamble(resolvePersona(meta, personaId), meta.traits);

  // Get enabled documents sorted by weight (desc) then priority (asc)
  // Higher weight = more important = included first
  const docs = meta.documents
    .filter(d => d.enabled && d.category !== 'behavioral')
    .sort((a, b) => {
      const weightA = a.weight || 5;
      const weightB = b.weight || 5;
      if (weightB !== weightA) return weightB - weightA; // Higher weight first
      return a.priority - b.priority; // Then by priority
    });

  const operatorGuidance = 'Use verified identity facts for identity and apply the operator’s preferences within the current task.';
  let operatorContext = '';
  let reference = '';
  const documentsUsed = [];
  let tokenCount = preamble.length;
  // Reserve both frames and a truncation marker within the rough token budget.
  const maxChars = Math.max(0, maxTokens * 4 - operatorGuidance.length - UNTRUSTED_REFERENCE_NOTICE.length - 100);

  // Non-agent workflows opt out before decryption. Agent injection requires
  // both the saved setting and each fact's share_with_twin flag. Retrieval
  // failure leaves other prompt context available, including on CoS spawns.
  if (includePrivacyContext && meta.settings?.includePrivacyContext === true) {
    const privacyBlock = await getPrivacyTwinContext()
      .catch(() => { console.log('⚠️ Privacy twin context retrieval failed'); return ''; });
    if (privacyBlock && tokenCount + privacyBlock.length + 8 <= maxChars) {
      operatorContext += `${privacyBlock}\n\n---\n\n`;
      tokenCount += privacyBlock.length + 8;
    }
  }

  for (const doc of docs) {
    const filePath = join(DIGITAL_TWIN_DIR, doc.filename);
    if (!existsSync(filePath)) continue;

    const content = await readTwinDoc(filePath);
    if (!content.trim()) continue;
    const separator = '\n\n---\n\n';
    const remaining = maxChars - tokenCount;
    const truncated = content.length + separator.length > remaining;
    if (truncated && remaining <= 500) break;

    const suffix = '\n\n[Truncated due to token limit]\n';
    const block = truncated ? content.slice(0, remaining - suffix.length) + suffix : content + separator;
    if (doc.operatorContentSha && doc.operatorContentSha === sha256Text(content)) operatorContext += block;
    else reference += block;
    documentsUsed.push(doc.filename);
    tokenCount += block.length;
    if (truncated) break;
  }

  const authoritativeBlock = frameAuthoritativeContext(operatorGuidance,
    fenceBlock(DIGITAL_TWIN_REFERENCE_LABEL, operatorContext, maxChars));
  const referenceBlock = reference.trim()
    ? `${UNTRUSTED_REFERENCE_NOTICE}\n${fenceBlock('Digital twin documents for reference', reference, maxChars)}`
    : '';
  return { content: [preamble.trim(), authoritativeBlock, referenceBlock].filter(Boolean).join('\n\n'), documentsUsed };
}

export const getSoulForPrompt = getDigitalTwinForPrompt; // Alias for backwards compatibility
