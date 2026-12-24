/**
 * The managed untrusted-content API's request layer: credential scope, HTTP status mapping, readiness and repo scans.
 *
 * Contract: docs/MANAGED_UNTRUSTED_API.md. Screening and model calls stay in
 * `untrustedContent.js`, whose tool-free transport this layer never bypasses.
 * Every function takes the authenticated grant (`req.managedUntrustedAuth`).
 */
import { CLASSIFIERS_DISABLED, CLASSIFIERS_NOT_INSTALLED, CLASSIFIERS_NOT_READY } from '../lib/decisionEngineSettings.js';
import { ServerError } from '../lib/errorHandler.js';
import { getJevTemplateDecision } from '../lib/jevDecisions.js';
import { compileCallerSchema, normalizeManagedRepoUrl } from '../lib/managedUntrustedValidation.js';
import { isUntrustedContentProvider, resolveActorPreset, resolveUntrustedContentPolicy, selectUntrustedContentProvider } from '../lib/untrustedContent.js';
import { resolveUntrustedContentWindow } from '../lib/untrustedContentWindow.js';

const MANAGED_INTAKE_TAG = 'managed-intake';

const badRequest = (message, code = 'MANAGED_UNTRUSTED_INVALID') => new ServerError(message, { status: 400, code });
const forbidden = (message) => new ServerError(message, { status: 403, code: 'MANAGED_UNTRUSTED_SCOPE' });

function requireSource(auth, source) {
  if (!auth.sources.includes(source)) throw forbidden('This credential is not granted that source.');
}

function compileOrThrow(schema, label) {
  const compiled = compileCallerSchema(schema, label);
  if (compiled.error) throw badRequest(compiled.error);
  return { validator: compiled.validator, jsonSchema: schema };
}

// Input the caller can fix is a 400, a completed screening block a 422, and
// everything else (guard or provider not ready, provider failure) a 503.
const CALLER_INPUT_CODES = new Set(['untrusted-content-empty', 'untrusted-content-too-large']);
const statusFor = result => (result.ok ? 200 : result.blocked ? 422 : CALLER_INPUT_CODES.has(result.code) ? 400 : 503);

/** POST /analyze. Returns `{ status, body }`. */
export async function analyzeForApp(auth, body) {
  requireSource(auth, body.source);
  const analysis = compileOrThrow(body.analysisSchema, 'analysisSchema');
  const actor = body.actor ? { ...body.actor, output: compileOrThrow(body.actor.outputSchema, 'actor.outputSchema') } : null;
  // Refuse an ungranted preset before any model call, not only after the analysis.
  if (actor && !auth.actorPresets.includes(actor.preset)) throw forbidden('This credential is not granted that actor preset.');
  const { runManagedUntrustedAnalysis } = await import('./untrustedContent.js');
  const result = await runManagedUntrustedAnalysis({
    source: body.source, evidence: body.evidence, task: body.task, analysis, actor, allowedPresets: auth.actorPresets,
  });
  const { blocked: _blocked, ...rest } = result;
  return { status: statusFor(result), body: rest };
}

/** POST /classify-batch. Items are independent: one blocked or failed item never touches another. */
export async function classifyBatchForApp(auth, body) {
  requireSource(auth, body.source);
  const { classifyManagedReply } = await import('./untrustedContent.js');
  const results = [];
  for (const item of body.items) {
    const verdict = await classifyManagedReply({ source: body.source, text: item.text, options: body.options })
      .catch(() => ({ choice: null, screened: 'unavailable', abstained: false, via: null, code: 'managed-untrusted-item-failed' }));
    results.push({ id: item.id, ...verdict });
  }
  return { results };
}

const ready = () => ({ ready: true });
const notReady = code => ({ ready: false, code });

/** GET /status. Readiness codes only: no endpoints, credentials, paths or model names. */
export async function readinessForApp(auth) {
  const [{ readSettingsStrict }, { getAllProviders }, { getModelAbuseGuardStatus }] = await Promise.all([
    import('./settings.js'), import('./provider/providers.js'), import('./modelAbuseGuard.js'),
  ]);
  const guardStatus = await getModelAbuseGuardStatus().catch(() => null);
  const guard = guardStatus?.ready ? ready() : notReady(guardStatus ? `guard-${guardStatus.setupState}` : 'guard-status-unavailable');
  const state = await readSettingsStrict();
  if (state.corrupt) {
    const unreadable = notReady('untrusted-content-settings-unreadable');
    return { guard, sources: Object.fromEntries(auth.sources.map(source => [source, unreadable])), actorPresets: Object.fromEntries(auth.actorPresets.map(id => [id, unreadable])), classifier: await classifierReadiness() };
  }
  const settings = state.settings.untrustedContent;
  const providers = (await getAllProviders()).providers || [];
  const sources = Object.fromEntries(auth.sources.map(source => {
    const policy = resolveUntrustedContentPolicy(settings, source);
    if (!policy) return [source, notReady('untrusted-content-policy-invalid')];
    const selection = selectUntrustedContentProvider({ providers, policy, source, windowOf: resolveUntrustedContentWindow });
    return [source, selection.provider ? ready() : notReady(selection.code)];
  }));
  const actorPresets = Object.fromEntries(auth.actorPresets.map(id => {
    const preset = resolveActorPreset(settings, id);
    if (!preset) return [id, notReady('managed-untrusted-preset-unknown')];
    const provider = providers.find(item => item.id === preset.providerId);
    const eligibleSources = auth.sources.filter(source => isUntrustedContentProvider(provider, source));
    return [id, eligibleSources.length ? { ready: true, eligibleSources } : notReady('untrusted-content-provider-unavailable')];
  }));
  return { guard, sources, actorPresets, classifier: await classifierReadiness() };
}

// The availability read's missing-condition codes under the names this API already publishes.
const CLASSIFIER_READINESS_CODES = {
  [CLASSIFIERS_DISABLED]: 'classifier-feature-disabled',
  [CLASSIFIERS_NOT_INSTALLED]: 'classifier-not-installed',
  [CLASSIFIERS_NOT_READY]: 'classifier-not-ready',
};

/**
 * Ready when the feature is on and an engine that may answer the template
 * decision is installed and ready, from the one availability read. Codes only
 * (no engine names): which of the three conditions is missing. An engine pin
 * narrows the answer to the pinned engine.
 */
async function classifierReadiness() {
  const [{ getDecisionClassifierAvailability }, { MANAGED_REPLY_TEMPLATE_DECISION }] = await Promise.all([
    import('./decisionEngines.js'), import('./untrustedContent.js'),
  ]);
  const availability = await getDecisionClassifierAvailability();
  const profile = availability.profiles[getJevTemplateDecision(MANAGED_REPLY_TEMPLATE_DECISION)?.profile];
  return profile?.available ? ready() : notReady(CLASSIFIER_READINESS_CODES[profile?.code] ?? 'classifier-not-installed');
}

/**
 * The managed-intake status of a link: `queued | cloning | scanning | clean | flagged | failed`
 * plus the verdict word. Never the report text or a filesystem path.
 */
export function repoScanStatus(link) {
  const verdict = link.malwareScan?.verdict ?? null;
  const base = { id: link.id, url: link.url, verdict: ['CLEAN', 'CAUTION', 'DANGEROUS'].includes(verdict) ? verdict : null };
  if (link.cloneStatus === 'failed') return { ...base, status: 'failed' };
  if (link.cloneStatus === 'cloning') return { ...base, status: 'cloning' };
  if (link.cloneStatus !== 'cloned' || !link.malwareScan) return { ...base, status: 'queued' };
  if (link.malwareScan.status === 'queued') return { ...base, status: 'scanning' };
  if (link.malwareScan.status === 'completed' && base.verdict) return { ...base, status: base.verdict === 'CLEAN' ? 'clean' : 'flagged' };
  return { ...base, status: 'failed' };
}

function requireRepoScan(auth) {
  if (!auth.repoScan) throw forbidden('This credential is not granted repository scans.');
}

/**
 * POST /repo-scan. Validates the URL before any write, then reuses an existing
 * link for the same repository (tagging it as managed intake) or creates one
 * that clones and queues the read-only malware scan. A scan queues a CoS agent,
 * so the calling app invokes this only on an explicit operator action.
 */
export async function startRepoScanForApp(auth, body) {
  requireRepoScan(auth);
  const url = normalizeManagedRepoUrl(body.url);
  if (!url) throw badRequest('Only https://github.com/<owner>/<repo> URLs can be scanned.', 'MANAGED_UNTRUSTED_REPO_URL');
  const [storage, brainLinks, { queueMalwareScan }, { patchIfUrl }] = await Promise.all([
    import('./brain/brainStorage.js'), import('./brain/brainLinks.js'), import('./repoIntake.js'), import('../lib/brainLinkLocalFields.js'),
  ]);
  const existing = await storage.getLinkByUrl(url);
  if (!existing) {
    const link = await brainLinks.createLinkFromUrl(url, { autoClone: true, repoIntake: { malwareScan: true }, tags: [MANAGED_INTAKE_TAG] });
    console.log(`🛡️ Managed app ${auth.appId} requested a repository scan: link=${link.id}`);
    return repoScanStatus(link);
  }
  // A link the operator saved earlier keeps its own tags and intake; this adds
  // the managed-intake tag (so the app may read its status) and the scan request.
  const tags = existing.tags?.includes(MANAGED_INTAKE_TAG) ? existing.tags : [...(existing.tags || []), MANAGED_INTAKE_TAG];
  const activeScan = existing.malwareScan && existing.malwareScan.status !== 'failed';
  let link = await storage.updateLink(existing.id, {
    tags, ...(activeScan ? {} : { repoIntake: { ...(existing.repoIntake || {}), malwareScan: true } }),
  });
  if (!activeScan) {
    if (link.cloneStatus === 'cloned') {
      const queued = await queueMalwareScan(link);
      if (queued.queued) link = await storage.updateLinkWith(link.id, patchIfUrl(url, queued.linkPatch)) ?? link;
      else if (queued.reason === 'not-cloned') {
        // The recorded clone is gone from disk; clone again, and the stored intake queues the scan.
        link = await brainLinks.cloneRepoInBackground(link.id, url) ?? link;
      }
    } else if (link.cloneStatus !== 'cloning' && link.cloneStatus !== 'pending') {
      link = await brainLinks.cloneRepoInBackground(link.id, url) ?? link;
    }
  }
  console.log(`🛡️ Managed app ${auth.appId} requested a repository scan: link=${link.id} (existing)`);
  return repoScanStatus(link);
}

/** GET /repo-scan/:id. Only links that went through managed intake are visible. */
export async function getRepoScanForApp(auth, id) {
  requireRepoScan(auth);
  const { getLinkById } = await import('./brain/brainStorage.js');
  const link = await getLinkById(id);
  if (!link || !link.tags?.includes(MANAGED_INTAKE_TAG)) throw new ServerError('Repository scan not found.', { status: 404, code: 'NOT_FOUND' });
  return repoScanStatus(link);
}
