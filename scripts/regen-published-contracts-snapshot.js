#!/usr/bin/env node
/** Regenerate the checked-in JSON Schema snapshot of generated schemas in published contracts. */
import { readFile, writeFile } from 'node:fs/promises';
import { z } from '../server/lib/schema/index.js';
import { isGeneratedJSONSchema } from '../server/lib/schema/jsonSchema.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

export const PUBLISHED_CONTRACTS_SNAPSHOT_PATH = new URL(
  '../server/lib/schema/fixtures/publishedContracts.snapshot.json',
  import.meta.url,
);

// Retain the path to every generated schema, including schemas embedded in a
// handwritten envelope. Array positions become keys so no empty slots are stored.
function generatedSchemaSubtree(value) {
  if (isGeneratedJSONSchema(value)) return value;
  if (!value || typeof value !== 'object') return undefined;

  const children = Object.entries(value).flatMap(([key, child]) => {
    const subtree = generatedSchemaSubtree(child);
    return subtree === undefined ? [] : [[key, subtree]];
  });
  return children.length ? Object.fromEntries(children) : undefined;
}

export async function publishedContracts(schema) {
  const { API_OPERATION_CONTRACTS } = await import('../server/lib/apiOperationContracts.js');
  const { SOCKET_EVENT_CONTRACTS } = await import('../server/lib/socketEventContracts.js');
  const { advertiseAgentContextTools } = await import('../server/lib/agent/agentContextValidation.js');
  const { getCosToolCatalog } = await import('../server/services/cos/cosToolRegistry.js');
  const sample = schema.object({
    number: schema.coerce.number().int().min(0).default(1),
    label: schema.string().trim().min(1).describe('A label').optional(),
    nested: schema.union([schema.literal('yes'), schema.null()]),
  });
  return {
    api: generatedSchemaSubtree(API_OPERATION_CONTRACTS),
    sockets: generatedSchemaSubtree(SOCKET_EVENT_CONTRACTS),
    agentContextTools: generatedSchemaSubtree(Object.fromEntries(
      advertiseAgentContextTools().map(({ name, inputSchema, outputSchema }) => [name, { inputSchema, outputSchema }]),
    )),
    cosTools: generatedSchemaSubtree(Object.fromEntries(
      getCosToolCatalog().tools.map(({ name, input_schema, output_schema }) => [name, { input_schema, output_schema }]),
    )),
    modes: [schema.toJSONSchema(sample), schema.toJSONSchema(sample, { io: 'input' })],
  };
}

export async function runCli({ snapshotPath = PUBLISHED_CONTRACTS_SNAPSHOT_PATH } = {}) {
  // Use one space per level to keep nested schema lines readable in a compact fixture.
  const text = JSON.stringify(await publishedContracts(z), null, 1) + '\n';
  const committed = await readFile(snapshotPath, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (text === committed) {
    console.log('✅ Published contracts snapshot is already current');
    return 0;
  }

  await writeFile(snapshotPath, text);
  console.log('📋 Regenerated the published contracts snapshot');
  return 0;
}

if (isDirectlyInvoked(import.meta.url)) process.exitCode = await runCli();
