/**
 * Scrub revoked vault values from local Digital Twin and CoS run artifacts before forgetting their ciphertext.
 */

import { basename, join } from 'node:path';
import { atomicWrite, PATHS, safeJSONParse } from '../../lib/fileUtils.js';
import { COS_AGENT_ID_RE, COS_ARCHIVE_DATE_RE } from '../../lib/peer/peerSyncValidation.js';
import { hasStoredPrivacyFacts, redactActivePrivateOutput, redactStoredPrivacyPrompt, scrubOutsideStoredNotice } from '../../lib/privacyPrompt.js';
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

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Free-text record keys that can echo a vault value; ids, paths and branch names stay untouched.
const AGENT_PROSE_KEYS = ['output', 'result', 'error', 'taskDescription'];
const AGENT_METADATA_PROSE_KEYS = [
  'taskSummary', 'simplifySummary', 'taskDescription', 'outputSummary', 'prompt',
  'taskOutcome', 'auditAssessment', 'error', 'warnings',
];

// Scrub the named keys of `record` in place and report whether any changed.
function scrubKeys(record, keys, scrubValue) {
  let changed = false;
  if (!record || typeof record !== 'object') return changed;
  for (const key of keys) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    const cleaned = scrubStrings(value, scrubValue);
    if (!sameJson(cleaned, value)) { record[key] = cleaned; changed = true; }
  }
  return changed;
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
  const stored = promptHasFacts ? scrubOutsideStoredNotice(redactStoredPrivacyPrompt(prompt), scrubValue) : prompt;
  const output = await readArtifact(outputPath);
  const metadataPatch = {};
  if (output !== null) {
    const cleaned = scrubValue(output);
    if (cleaned !== output) await atomicWrite(outputPath, cleaned);
    const size = Buffer.byteLength(cleaned);
    if (typeof metadata?.outputSize === 'number' && size !== metadata.outputSize) metadataPatch.outputSize = size;
  }
  // TUI providers keep the complete model answer beside output.txt.
  const tuiResponsePath = join(directory, 'tui-response.txt');
  const tuiResponse = await readArtifact(tuiResponsePath);
  if (tuiResponse !== null) {
    const cleaned = scrubValue(tuiResponse);
    if (cleaned !== tuiResponse) await atomicWrite(tuiResponsePath, cleaned);
  }
  if (previewHasFacts || (promptHasFacts && preview !== null)) {
    const storedPreview = (promptHasFacts ? stored : scrubOutsideStoredNotice(redactStoredPrivacyPrompt(preview), scrubValue)).slice(0, 500);
    if (storedPreview !== preview) metadataPatch.prompt = storedPreview;
  }
  // Runs scrubbed without `values` skip the whole-record pass, so cover the failure text here.
  if (!values && metadata && typeof metadata === 'object') {
    const failure = { error: metadata.error, errorAnalysis: metadata.errorAnalysis };
    if (scrubKeys(failure, ['error', 'errorAnalysis'], scrubValue)) Object.assign(metadataPatch, failure);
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
    if (!agent || typeof agent !== 'object') continue;
    const changed = scrubKeys(agent, AGENT_PROSE_KEYS, scrubValue);
    if (scrubKeys(agent.metadata, AGENT_METADATA_PROSE_KEYS, scrubValue) || changed) changedAgentIds.push(agentId);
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
