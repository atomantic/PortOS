import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { atomicWrite } from '../lib/fileUtils.js';
import { publishRuntimeFiles } from '../lib/runtimeFilePublication.js';
import { runnerAgentIdSchema } from './agentIdValidation.js';

export async function persistRunnerCompletion(agentsDir, agentId, output, metadata) {
  if (!runnerAgentIdSchema.safeParse(agentId).success) throw new Error('Invalid agent id');
  const agentDir = join(agentsDir, agentId);
  const outputPath = join(agentDir, 'output.txt');
  const metadataPath = join(agentDir, 'metadata.json');
  // The server creates this directory at dispatch and may move it before reaping
  // the runner. Neither publication nor rollback should recreate the flat path.
  const writeOptions = { createParent: false };
  return publishRuntimeFiles([outputPath, metadataPath], async () => {
    try {
      await atomicWrite(outputPath, output, writeOptions);
      if (!metadata) return;
      const existing = await readFile(metadataPath, 'utf-8').then(JSON.parse).catch(err => {
        if (err.code === 'ENOENT') return {};
        // Corrupt prior metadata must not block recording the terminal result.
        if (err instanceof SyntaxError) {
          console.warn(`⚠️ Agent ${agentId} metadata.json is corrupt (${err.message}) — rewriting from completion data`);
          return {};
        }
        throw err;
      });
      await atomicWrite(metadataPath, {
        ...existing, agentId, ...metadata, outputSize: Buffer.byteLength(output),
      }, writeOptions);
    } catch (err) {
      if (err.code === 'ENOENT') return { archived: true };
      throw err;
    }
  }, writeOptions);
}
