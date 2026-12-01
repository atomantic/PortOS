import {
  buildCapabilityRows,
  networkRow,
  providersRow,
  summarizeCapabilities,
  summarizeSetupCapabilities,
} from '../lib/capabilityMap.js';
import { getAllProviders } from './provider/providers.js';
import { getProviderPrerequisiteReadinessMap } from './provider/providerPrerequisites.js';
import { getProviderReadinessMap } from './provider/providerReadiness.js';
import { getAllProviderStatuses } from './provider/providerStatus.js';
import { listAccounts as listCalendarAccounts } from './calendarAccounts.js';
import { listAccounts as listMessageAccounts } from './messageAccounts.js';
import { countMemories } from './memoryBackend.js';
import { resolveEmbeddingSource } from './memoryEmbeddings.js';
import { getVoiceConfig } from './voice/config.js';
import { getNetworkExposureSetupStatus } from '../lib/networkExposure.js';
import { getGenomeSummary } from './genome.js';
import { getSettings } from './settings.js';
import * as telegram from './telegram.js';
import * as telegramBridge from './telegramBridge.js';
import { getAppStatusSummary } from './appProcessStatus.js';


// Resolve whether memory embedding is configured, through the same resolver
// memoryEmbeddings uses (settings.embeddings, else the legacy CoS pair) but
// without the live LM Studio probe — the probe auto-loads a model as a side
// effect, which a read-only status page must not trigger.
async function resolveEmbeddingProviderConfigured() {
  const source = await resolveEmbeddingSource();
  return !source.disabled && !!source.endpoint;
}

async function resolveTelegram() {
  const settings = await getSettings();
  const method = settings?.telegram?.method || 'manual';
  if (method === 'mcp-bridge') {
    const status = telegramBridge.getStatus();
    return { method, hasToken: status.hasBotToken, hasChatId: status.hasChatId, connected: status.connected };
  }
  const status = telegram.getStatus();
  return {
    method,
    hasToken: !!settings?.secrets?.telegram?.token,
    hasChatId: !!settings?.telegram?.chatId,
    connected: status.connected,
  };
}

const readinessFailed = (unavailable, id, fallback) => () => {
  unavailable.add(id);
  return fallback;
};

const markUnavailable = (row, unavailable) => unavailable.has(row.id)
  ? { ...row, status: 'warn', summary: 'Readiness unavailable — probe failed', setupComplete: false }
  : row;

async function getProviderSetupInputs(unavailable) {
  const data = await getAllProviders().catch(readinessFailed(unavailable, 'providers', { providers: [] }));
  const providers = Array.isArray(data?.providers) ? data.providers : [];
  const enabled = providers.filter((provider) => provider?.enabled !== false);
  const [providerPrerequisiteReadiness, providerLocalReadiness, providerStatuses] = await Promise.all([
    getProviderPrerequisiteReadinessMap(providers, { candidates: enabled })
      .catch(readinessFailed(unavailable, 'providers', null)),
    getProviderReadinessMap(enabled).catch(readinessFailed(unavailable, 'providers', null)),
    Promise.resolve().then(() => getAllProviderStatuses()).catch(readinessFailed(unavailable, 'providers', {})),
  ]);
  return { providers, providerPrerequisiteReadiness, providerLocalReadiness, providerStatuses };
}

/** Setup banner's inputs, without the optional integration probes or full setup guide. */
export async function getShellSetupStatus() {
  const unavailable = new Set();
  const [network, providers] = await Promise.all([
    getNetworkExposureSetupStatus().catch(readinessFailed(unavailable, 'network', {})),
    getProviderSetupInputs(unavailable),
  ]);
  const capabilities = [
    networkRow(network),
    providersRow(providers.providers, providers.providerStatuses, providers.providerPrerequisiteReadiness, providers.providerLocalReadiness),
  ].map(row => markUnavailable(row, unavailable))
    .map(({ id, summary, setupRequired, setupComplete, detail }) => ({
      id, summary, setupRequired, setupComplete,
      ...(unavailable.has(id) || (!setupComplete && detail?.unknown > 0) ? { checkUnavailable: true } : {}),
    }));
  const { id, title } = network.setup?.nextStep ?? {};
  return { setup: summarizeSetupCapabilities(capabilities), capabilities, network: { setup: { nextStep: id ? { id, title } : null } } };
}

// GET /api/capabilities — capability map of every connected system.
export async function getCapabilitiesSnapshot() {
  const unavailable = new Set();
  const failed = (id, fallback) => readinessFailed(unavailable, id, fallback);
  const [
    providerInputs,
    calendarAccounts,
    messageAccounts,
    memoryCount,
    embeddingProviderConfigured,
    voiceConfig,
    genome,
    telegramStatus,
    appSummary,
    network,
    settings,
  ] = await Promise.all([
    getProviderSetupInputs(unavailable),
    listCalendarAccounts().catch(failed('calendar', [])),
    listMessageAccounts().catch(failed('messages', [])),
    countMemories({ status: 'active' }).catch(failed('brain', 0)),
    resolveEmbeddingProviderConfigured().catch(failed('brain', false)),
    getVoiceConfig().catch(failed('voice', {})),
    getGenomeSummary().catch(failed('genome', { uploaded: false })),
    resolveTelegram().catch(failed('telegram', {})),
    getAppStatusSummary().catch(failed('apps', { total: 0 })),
    getNetworkExposureSetupStatus().catch(failed('network', {})),
    getSettings(),
  ]);

  const rows = buildCapabilityRows({
    ...providerInputs,
    calendarAccounts,
    messageAccounts,
    memoryCount: Number(memoryCount) || 0,
    embeddingProviderConfigured,
    voiceConfig,
    network,
    genome,
    telegram: telegramStatus,
    appSummary,
  }).map(row => markUnavailable(row, unavailable));

  return {
    timestamp: new Date().toISOString(),
    summary: summarizeCapabilities(rows),
    optionalSummary: summarizeCapabilities(rows.filter((row) => row.setupRequired !== true && row.id !== 'network')),
    setup: summarizeSetupCapabilities(rows),
    capabilities: rows,
    network,
    networkSetupPreference: settings.networkSetupPreference || null,
  };
}

