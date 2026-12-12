/** Move stored Ollama endpoints that match the old shipped defaults to IPv4 loopback. */

import { readProvidersDoc, writeJsonAtomic } from './_lib.js';

const PREVIOUS_BASE_URL = 'http://localhost:11434';
const IPV4_BASE_URL = 'http://127.0.0.1:11434';
const PREVIOUS_OPENAI_URL = `${PREVIOUS_BASE_URL}/v1`;
const IPV4_OPENAI_URL = `${IPV4_BASE_URL}/v1`;

function migrateOpenCodeConfig(envVars) {
  if (typeof envVars?.OPENCODE_CONFIG_CONTENT !== 'string') return false;

  let config;
  try {
    config = JSON.parse(envVars.OPENCODE_CONFIG_CONTENT);
  } catch {
    return false;
  }

  const options = config?.provider?.ollama?.options;
  if (options?.baseURL !== PREVIOUS_OPENAI_URL) return false;
  options.baseURL = IPV4_OPENAI_URL;
  envVars.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  return true;
}

function migrateProvider(record) {
  const envVars = record?.envVars;
  let changed = migrateOpenCodeConfig(envVars);
  if (record?.endpoint === PREVIOUS_BASE_URL || record?.endpoint === PREVIOUS_OPENAI_URL) {
    record.endpoint = record.endpoint === PREVIOUS_OPENAI_URL ? IPV4_OPENAI_URL : IPV4_BASE_URL;
    changed = true;
  }
  if (envVars?.ANTHROPIC_BASE_URL === PREVIOUS_BASE_URL) {
    envVars.ANTHROPIC_BASE_URL = IPV4_BASE_URL;
    changed = true;
  }
  return changed;
}

export default {
  async up({ rootDir }) {
    const doc = await readProvidersDoc({ rootDir });
    if (!doc.ok) {
      if (doc.reason !== 'no-file') throw new Error('Cannot migrate Ollama endpoints in an unreadable providers.json');
      return { updated: 0 };
    }

    const updated = Object.values(doc.providers).filter(migrateProvider).length;
    if (updated > 0) {
      await writeJsonAtomic(doc.path, doc.config);
      console.log(`📝 providers.json: updated Ollama loopback defaults in ${updated} provider record(s)`);
    }
    return { updated };
  },
};
