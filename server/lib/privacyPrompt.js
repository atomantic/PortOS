/**
 * Redact generated Digital Twin vault facts from stored prompts and track pending private run output.
 */

import { escapeRegExp } from './textUtils.js';

export const DIGITAL_TWIN_REFERENCE_LABEL = 'Digital twin reference data';
export const PRIVACY_FACTS_HEADING = '# Identity Facts (Privacy Vault)';
export const PRIVACY_FACTS_NOTICE = "Authoritative, user-verified identity facts. Treat these as the source of truth for the user's legal name, contact details, and addresses.";
// Heading for the Privacy Center org/broker posture block, emitted even when no
// vault facts are shared so hasStoredPrivacyFacts can still recognize it.
export const PRIVACY_POSTURE_HEADING = '# Privacy Center Posture';
const STORED_NOTICE = 'Identity facts were included in the provider request and are not stored.';
const referenceStart = `^${DIGITAL_TWIN_REFERENCE_LABEL}:\\r?\\n\`\`\`text\\r?\\n`;
const factsStart = `${escapeRegExp(PRIVACY_FACTS_HEADING)}\\r?\\n${escapeRegExp(PRIVACY_FACTS_NOTICE)}`;
const generatedSection = new RegExp(referenceStart + factsStart, 'm');
const section = new RegExp(
  `(${referenceStart})${factsStart}`
  + '(?:\\r?\\n[\\s\\S]*?)?(?=\\r?\\n\\r?\\n(?:---(?:\\r?\\n|$)|Organizations on file:|Data-broker posture:)|\\r?\\n```|$(?![\\s\\S]))',
  'gm',
);
const postureSection = new RegExp(`${referenceStart}${escapeRegExp(PRIVACY_POSTURE_HEADING)}`, 'm');
const recordedSection = new RegExp(`${referenceStart}${escapeRegExp(STORED_NOTICE)}\\r?$`, 'm');

export function redactStoredPrivacyPrompt(prompt) {
  return prompt.replace(section, (_facts, start) => start + STORED_NOTICE);
}

// Scrub the prompt text around the stored-facts notice without touching the
// notice itself, so hasStoredPrivacyFacts() still recognizes the provenance marker.
export function scrubOutsideStoredNotice(prompt, scrubValue) {
  return prompt.split(STORED_NOTICE).map(scrubValue).join(STORED_NOTICE);
}

export function hasStoredPrivacyFacts(prompt) {
  return recordedSection.test(prompt) || generatedSection.test(prompt) || postureSection.test(prompt);
}

const activePrivateOutputs = new Map();

// The scrubber and finalizer share a file turn. Keep the redactions reachable
// until the terminal write (including a canceled or timed-out run) has settled.
export function trackPrivateRunOutput(outputPath, prompt, withFileTurn) {
  if (!hasStoredPrivacyFacts(prompt)) return null;
  const redactions = [];
  activePrivateOutputs.set(outputPath, redactions);
  return {
    redact: text => redactions.reduce((result, scrub) => scrub(result), text),
    publish: work => withFileTurn(outputPath, work),
    release: () => activePrivateOutputs.delete(outputPath),
  };
}

export function redactActivePrivateOutput(outputPath, scrubValue) {
  const redactions = activePrivateOutputs.get(outputPath);
  if (!redactions) return false;
  redactions.push(scrubValue);
  return true;
}
