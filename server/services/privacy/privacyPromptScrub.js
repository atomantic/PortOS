/**
 * Scrub revoked vault values from local Digital Twin and CoS run artifacts before forgetting their ciphertext.
 */

import { basename, join } from 'path';
import { atomicWrite, PATHS, safeJSONParse } from '../../lib/fileUtils.js';
import { COS_AGENT_ID_RE, COS_ARCHIVE_DATE_RE } from '../../lib/peer/peerSyncValidation.js';
import { hasStoredPrivacyFacts, redactActivePrivateOutput, redactStoredPrivacyPrompt } from '../../lib/privacyPrompt.js';
import { withRuntimeFileTurn } from '../../lib/runtimeFilePublication.js';
import { invalidateArchivedRecord } from '../cos/cosAgentIndex.js';
import { scrubAgentRecordings } from '../cos/cosAgentStorage.js';
import { childDirectories, readArtifact, withPrivacyScrub } from './privacyScrubFiles.js';
import { historicalRedactor, scrubHistoricalScorer, updateHistoricalFeedback } from './privacyTwinHistory.js';
import { loadState, saveState, withStateLock } from '../cos/cosState.js';

async function* agentDirectories(root) {
  for await (const path of childDirectories(root, COS_AGENT_ID_RE)) {
    if (COS_ARCHIVE_DATE_RE.test(basename(path))) {
      yield* childDirectories(path, COS_AGENT_ID_RE);
    } else {
      yield path;
    }
  }
}

// Archived metadata.json is the persisted agent record (summaries, task
// description, result, error), so every string in it can echo a vault value.
function scrubStrings(value, scrubValue) {
  if (typeof value === 'string') return scrubValue(value);
  if (Array.isArray(value)) return value.map(item => scrubStrings(item, scrubValue));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubStrings(item, scrubValue)]));
  }
  return value;
}

async function scrubDirectory(directory, scrubValue, privateAgentIds, values) {
  const promptPath = join(directory, 'prompt.txt');
  const prompt = await readArtifact(promptPath);
  const promptHasFacts = prompt !== null && hasStoredPrivacyFacts(prompt);
  const metadataPath = join(directory, 'metadata.json');
  const metadata = safeJSONParse(await readArtifact(metadataPath), null);
  // Revocation passes (values set) also scrub echoed values from archived agent records.
  const scrubbedMetadata = values && metadata && typeof metadata === 'object' ? scrubStrings(metadata, scrubValue) : metadata;
  const metadataHasFacts = scrubbedMetadata !== metadata && JSON.stringify(scrubbedMetadata) !== JSON.stringify(metadata);
  const preview = typeof metadata?.prompt === 'string' ? metadata.prompt : null;
  const previewHasFacts = preview !== null && hasStoredPrivacyFacts(preview);
  const outputPath = join(directory, 'output.txt');
  const activePrivateOutput = redactActivePrivateOutput(outputPath, scrubValue);
  if (!activePrivateOutput && !promptHasFacts && !previewHasFacts && !metadataHasFacts && !privateAgentIds.has(metadata?.agentId)) {
    if (!values) return scrubHistoricalScorer(directory, metadata, prompt, scrubValue);
    return;
  }

  if (values) {
    privateAgentIds.add(basename(directory));
    await scrubAgentRecordings(directory, values);
  }
  const stored = promptHasFacts ? redactStoredPrivacyPrompt(prompt) : prompt;
  const output = await readArtifact(outputPath);
  const metadataPatch = {};
  if (output !== null) {
    const cleaned = scrubValue(output);
    if (cleaned !== output) await atomicWrite(outputPath, cleaned);
    const size = Buffer.byteLength(cleaned);
    if (typeof metadata?.outputSize === 'number' && size !== metadata.outputSize) metadataPatch.outputSize = size;
  }
  if (previewHasFacts || (promptHasFacts && preview !== null)) {
    const storedPreview = (promptHasFacts ? stored : redactStoredPrivacyPrompt(preview)).slice(0, 500);
    if (storedPreview !== preview) metadataPatch.prompt = storedPreview;
  }
  if (metadataHasFacts || Object.keys(metadataPatch).length) {
    await atomicWrite(metadataPath, { ...scrubbedMetadata, ...metadataPatch });
    if (values) invalidateArchivedRecord(basename(directory));
  }
  // Preserve the provenance marker after the rewrite so later vault
  // revocations can still find outputs from the same historical request.
  if (stored !== prompt) await atomicWrite(promptPath, stored);
  if (!values) await scrubHistoricalScorer(directory, { ...metadata, ...metadataPatch }, stored, scrubValue);
}

// Live agent output and summaries are persisted in the cos_agents rows, not in
// the on-disk archives, so they need their own scrub pass.
async function scrubStoredAgents(scrubValue) {
  const state = await loadState();
  const changedAgentIds = [];
  for (const [agentId, agent] of Object.entries(state.agents ?? {})) {
    let changed = false;
    if (Array.isArray(agent?.output)) {
      for (const entry of agent.output) {
        if (typeof entry?.line !== 'string') continue;
        const cleaned = scrubValue(entry.line);
        if (cleaned !== entry.line) { entry.line = cleaned; changed = true; }
      }
    }
    for (const key of ['taskSummary', 'simplifySummary']) {
      const value = agent?.metadata?.[key];
      if (typeof value !== 'string') continue;
      const cleaned = scrubValue(value);
      if (cleaned !== value) { agent.metadata[key] = cleaned; changed = true; }
    }
    if (changed) changedAgentIds.push(agentId);
  }
  if (changedAgentIds.length) await saveState(state, { changedAgentIds });
}

export async function scrubRevokedPrivacyFacts(encryptedValues) {
  if (encryptedValues.length === 0) return;
  // Keep ciphertext only while waiting for the scrub turn. Convert any failure
  // to a fixed error so paths, parse excerpts and values cannot reach a log.
  await withPrivacyScrub(async () => {
    const { decryptValue } = await import('../../lib/vaultCrypto.js');
    const values = [...new Set(encryptedValues.map(decryptValue).filter(value => value.trim()))];
    if (values.length === 0) return;
    const scrubValue = historicalRedactor(values);
    const privateAgentIds = new Set();
    await withStateLock(async () => {
      await scrubStoredAgents(scrubValue);
      for await (const directory of agentDirectories(PATHS.cosAgents)) {
        await scrubDirectory(directory, scrubValue, privateAgentIds, values);
      }
    }, 'scrubRevokedPrivacyFacts');
    for await (const directory of childDirectories(PATHS.runs, COS_AGENT_ID_RE)) {
      await withRuntimeFileTurn(join(directory, 'output.txt'), () => scrubDirectory(directory, scrubValue, privateAgentIds));
    }
    await updateHistoricalFeedback({ action: 'scrub' }, scrubValue);
  });
}
