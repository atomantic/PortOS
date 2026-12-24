/**
 * `isMachineLocalCosTask` excludes private assessments and explicitly machine-local tasks and agent
 * archives from federation.
 */

import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { hasStoredPrivacyFacts } from '../privacyPrompt.js';
import { safeJSONParse, tryReadFile } from '../fileUtils.js';
import { isPlainObject } from '../objects.js';
import { isPrivateSecurityTask } from '../privateSecurityPolicy.js';
import { isTruthyMeta } from '../metadataFlags.js';

/** Shared by live task transport and archived agent metadata/byte transport. */
export function isMachineLocalCosTask(task) {
  return isPrivateSecurityTask(task)
    || isTruthyMeta(task?.metadata?.machineLocal);
}

/**
 * Live agent records carry the same flags as their tasks (`machineLocal` is also set when
 * Privacy Vault facts were injected), so peer snapshots and the peer socket relay share one rule.
 */
export const isFederatableCosAgent = (agent) => !isMachineLocalCosTask(agent);

/**
 * Apply the same rule to discovery, direct byte serving and receipt, including pre-flag archives.
 * A receiver passes the paths of staged files so it can judge an archive before publishing it.
 */
export async function isFederatableCosArchive(directory, {
  metadataPath = join(directory, 'metadata.json'),
  promptPath = join(directory, 'prompt.txt'),
} = {}) {
  const metadata = safeJSONParse(await tryReadFile(metadataPath), null);
  if (!isPlainObject(metadata) || isMachineLocalCosTask(metadata)) return false;
  const prompt = await readFile(promptPath, 'utf8')
    .catch(error => error.code === 'ENOENT' ? '' : null);
  return prompt !== null && !hasStoredPrivacyFacts(prompt);
}
