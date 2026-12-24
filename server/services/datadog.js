/**
 * DataDog API Service
 * Supports multiple DataDog instances with API/App key authentication
 */

import { createHttpClient } from '../lib/httpClient.js';
import { countConfiguredInstances } from '../lib/instanceFeatureRegistry.js';
import path from 'node:path';
import { PATHS, readJSONFile } from '../lib/fileUtils.js';
import { writeSecureJson } from '../lib/secureAuthStore.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { ServerError } from '../lib/errorHandler.js';

const DATADOG_CONFIG_FILE = path.join(PATHS.data, 'datadog.json');
const queueInstanceWrite = createFileWriteQueue();

// Hostname-only pattern: no scheme, no path, no port, no special chars
const VALID_HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

function validateSite(site) {
  if (!site || !VALID_HOSTNAME_RE.test(site)) {
    throw new ServerError(`Invalid DataDog site hostname: "${site}". Must be a valid hostname (e.g., api.datadoghq.com)`, { status: 400, code: 'VALIDATION_ERROR' });
  }
}

// DataDog answers failures as `{ errors: ["Forbidden"] }`; prefer that text to the bare `HTTP 403`.
const datadogErrorMessage = (error) => {
  const first = error.response?.data?.errors?.[0];
  return typeof first === 'string' && first ? first : error.message;
};

async function resolveInstance(instanceId) {
  const config = await getInstances();
  const instances = config.instances ?? {};
  if (!Object.hasOwn(instances, instanceId) || !instances[instanceId]) {
    throw new ServerError(`DataDog instance ${instanceId} not found`, { status: 404, code: 'NOT_FOUND' });
  }
  return instances[instanceId];
}

function sanitizeQueryValue(value) {
  return String(value ?? '').replace(/"/g, '');
}
/**
 * Get DataDog instances configuration
 */
export async function getInstances() {
  return await readJSONFile(DATADOG_CONFIG_FILE, { instances: {} }, { strict: true });
}

// Whether this install has any DataDog instance configured — the signal the
// instance-feature registry uses to decide whether the DataDog nav entries
// should appear before the user has toggled the feature explicitly.
//
// Detection suppresses reader logging because its caller records the failure.
// Like getInstances(), `strict` makes a PRESENT-but-corrupt config
// throw instead of reading as the empty default, so the caller records
// "detection failed" and falls back to the shipped default rather than a
// confident "no instances" that would silently hide the DataDog navigation. An
// absent file still returns the empty default — absent is a trustworthy empty.
export async function hasConfiguredInstances() {
  const config = await readJSONFile(DATADOG_CONFIG_FILE, { instances: {} }, { logError: false, strict: true });
  return countConfiguredInstances(config, 'datadog.json') > 0;
}

/**
 * Save DataDog instances configuration
 */
export async function saveInstances(config) {
  await writeSecureJson(DATADOG_CONFIG_FILE, config);
}

/**
 * Add or update DataDog instance
 */
export async function upsertInstance(instanceId, instanceData, { mode = 'update' } = {}) {
  validateSite(instanceData.site);
  return queueInstanceWrite(async () => {
  const config = await getInstances();
  if (!config.instances) config.instances = {};

  const existing = Object.hasOwn(config.instances, instanceId) ? config.instances[instanceId] : undefined;
  // Checked inside the write queue so two racing creates cannot both succeed.
  if (mode === 'create' && existing) {
    throw new ServerError(`DataDog instance ${instanceId} already exists`, { status: 409, code: 'INSTANCE_EXISTS' });
  }

  config.instances[instanceId] = {
    ...existing,
    id: instanceId,
    name: instanceData.name,
    site: instanceData.site,
    apiKey: instanceData.apiKey || existing?.apiKey,
    appKey: instanceData.appKey || existing?.appKey,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  await saveInstances(config);
  return config.instances[instanceId];
  });
}

/**
 * Delete DataDog instance
 */
export async function deleteInstance(instanceId) {
  return queueInstanceWrite(async () => {
  const config = await getInstances();
  delete config.instances[instanceId];
  await saveInstances(config);
  });
}

function createDatadogClient(instance) {
  return createHttpClient({
    baseURL: `https://${instance.site}`,
    headers: {
      'DD-API-KEY': instance.apiKey,
      'DD-APPLICATION-KEY': instance.appKey,
      'Content-Type': 'application/json'
    },
    timeout: 30000
  });
}

/**
 * Test DataDog instance connection
 */
export async function testConnection(instanceId) {
  const instance = await resolveInstance(instanceId);
  const client = createDatadogClient(instance);

  try {
    await client.get('/api/v1/validate');
    return { success: true };
  } catch (error) {
    return { success: false, error: datadogErrorMessage(error) };
  }
}

/**
 * Search for errors in DataDog logs
 */
export async function searchErrors(instanceId, serviceName, environment = 'production', fromTime) {
  const instance = await resolveInstance(instanceId);
  const client = createDatadogClient(instance);
  const from = fromTime || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const response = await client.post('/api/v2/logs/events/search', {
    filter: {
      query: `status:error service:"${sanitizeQueryValue(serviceName)}" env:"${sanitizeQueryValue(environment)}"`,
      from
    },
    sort: '-timestamp',
    page: {
      limit: 100
    }
  }).catch((error) => {
    throw new ServerError(datadogErrorMessage(error), { status: 502, code: 'DATADOG_REQUEST_FAILED' });
  });

  return response.data;
}

export default {
  getInstances,
  saveInstances,
  upsertInstance,
  deleteInstance,
  testConnection,
  searchErrors
};
