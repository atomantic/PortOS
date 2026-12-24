import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Real gates, mounted routers and schemas. Stub the first service boundaries:
// refusal must happen before private reads, document writes or provider dispatch.
// The refusal/principal matrix lives in services/authGate.test.js and
// server/test/guards/modules/hostControlCoverage.test.js; this keeps one refusal and every authorized workflow.
const auth = vi.hoisted(() => ({ enabled: false }));
const effects = vi.hoisted(() => Object.fromEntries([
  'generateEnrichmentQuestion', 'processEnrichmentAnswer', 'analyzeEnrichmentList',
  'detectContradictions', 'analyzeWritingSamples', 'compareSpokenWrittenStyle',
  'analyzeTraits', 'calculateConfidence', 'analyzeAssessment', 'runTests',
  'generateDynamicTests', 'runValuesAlignmentTests', 'runAdversarialTests',
  'runMultiTurnTests', 'polishAvatarBio', 'analyzeImportedData', 'getPersonaById',
  'saveEnrichmentListDocument', 'createDocument', 'updateTraits',
  'saveImportAsDocument', 'analyzeIdentityImage', 'getTestHistory',
  'addTestsToSuite', 'refreshLocalConfidence',
].map(name => [name, vi.fn(async () => ({ id: 'example-record' }))])));
const privateReads = vi.hoisted(() => ({
  status: vi.fn(async () => ({})),
  listSnapshots: vi.fn(async () => []),
  getSnapshot: vi.fn(async () => ({ data: {} })),
  previewLegacyExport: vi.fn(async () => ({})),
}));
const evidence = vi.hoisted(() => ({
  aggregateTwinEvidence: vi.fn(async () => ({})),
  getObservedEvidence: vi.fn(async () => ({})),
}));
const spotify = vi.hoisted(() => ({
  openSpotifyBrowser: vi.fn(async () => ({})),
  importSpotifyFromBrowser: vi.fn(async () => ({})),
}));
vi.mock('../lib/fileUtils.js', async (original) => ({
  ...makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-twin-authority-') }),
}));
afterAll(cleanupTempDataRoots);
vi.mock('../services/auth.js', async (original) => ({
  ...await original(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyPassword: vi.fn(async () => true),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(), getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/instanceIdentity.js', () => ({
  loadData: vi.fn(async () => ({ peers: [{
    id: 'example-peer', instanceId: 'example-instance', enabled: true, syncSecret: 'a'.repeat(32),
  }] })),
}));
vi.mock('../services/digitalTwin/digital-twin.js', () => ({
  ...effects,
  getDigitalTwinStatus: privateReads.status,
}));
vi.mock('../services/timeCapsule.js', () => ({
  listSnapshots: privateReads.listSnapshots,
  getSnapshot: privateReads.getSnapshot,
}));
vi.mock('../services/legacyExport.js', () => ({
  previewLegacyExport: privateReads.previewLegacyExport,
}));
vi.mock('../services/twinEnrichment.js', () => evidence);
vi.mock('../services/spotifyBrowserImport.js', () => spotify);

import express from '../lib/http/index.js';
import enrichmentRoutes from './digital-twin/enrichment.js';
import analysisRoutes from './digital-twin/analysis.js';
import testRoutes from './digital-twin/tests.js';
import avatarBioRoutes from './digital-twin/avatar-bio.js';
import importRoutes from './digital-twin/import.js';
import evidenceRoutes from './digital-twin/evidence.js';
import documentRoutes from './digital-twin/documents.js';
import snapshotRoutes from './digital-twin/snapshots.js';
import statusRoutes from './digital-twin/status.js';
import legacyExportRoutes from './legacyExport.js';

const picker = { providerId: 'example-cli', model: 'example-model' };
const personaId = '00000000-0000-4000-8000-000000000001';
const items = [{ title: 'Example book', note: 'Example note' }];
const operations = [
  ['enrich/question', { category: 'favorite_books', providerOverride: picker.providerId }, effects.generateEnrichmentQuestion],
  ['enrich/answer', { questionId: personaId, category: 'favorite_books', question: 'Example question?', answer: 'Example answer', providerOverride: picker.providerId }, effects.processEnrichmentAnswer],
  ['enrich/analyze-list', { category: 'favorite_books', items, ...picker }, effects.analyzeEnrichmentList],
  ['validate/contradictions', picker, effects.detectContradictions],
  ['analyze-writing', { samples: ['Example writing sample'], ...picker }, effects.analyzeWritingSamples],
  ['style/spoken-written', { spokenTranscript: 'Example transcript. '.repeat(10), ...picker }, effects.compareSpokenWrittenStyle],
  ['traits/analyze', picker, effects.analyzeTraits],
  ['confidence/calculate', picker, effects.calculateConfidence],
  ['interview/analyze', { content: 'Example assessment. '.repeat(5), ...picker }, effects.analyzeAssessment],
  ['tests/run', { ...picker, personaId }, effects.runTests],
  ['tests/run-multi', { providers: [picker], personaId }, effects.runTests],
  ['tests/generate', picker, effects.generateDynamicTests],
  ['values-tests/run', { ...picker, personaId }, effects.runValuesAlignmentTests],
  ['adversarial-tests/run', { ...picker, personaId }, effects.runAdversarialTests],
  ['multi-turn-tests/run', { ...picker, personaId }, effects.runMultiTurnTests],
  ['avatar-bio/polish', picker, effects.polishAvatarBio],
  ['import/analyze', { source: 'goodreads', data: 'Example import data', ...picker }, effects.analyzeImportedData],
  ['import/spotify/browser/import', picker, spotify.importSpotifyFromBrowser],
  // Opens a tab in the operator's signed-in managed browser (#13055).
  ['import/spotify/browser/open', {}, spotify.openSpotifyBrowser],
];

const mounts = [[
  '/api/digital-twin',
  express.Router().use(enrichmentRoutes, analysisRoutes, testRoutes, avatarBioRoutes, importRoutes, evidenceRoutes, documentRoutes, snapshotRoutes, statusRoutes),
], ['/api/legacy-export', legacyExportRoutes]];
const writes = [
  ['enrich/save-list', { category: 'favorite_books', content: 'Example content', items }, effects.saveEnrichmentListDocument, 200, 'post'],
  ['documents', { filename: 'EXAMPLE.md', title: 'Example document', category: 'core', content: 'Example reference' }, effects.createDocument, 201, 'post'],
  ['tests', { tests: [{ testName: 'Example', prompt: 'Example?', expectedBehavior: 'Example', failureSignals: 'Example' }] }, effects.addTestsToSuite, 201, 'post'],
  ['traits', { bigFive: { O: 0.5 } }, effects.updateTraits, 200, 'put'],
  ['import/save', { source: 'goodreads', suggestedDoc: { filename: 'EXAMPLE.md', content: 'Example reference' } }, effects.saveImportAsDocument, 200, 'post'],
  ['twin-evidence/recompute', {}, evidence.aggregateTwinEvidence, 200, 'post'],
  ['identity/image', { imageDataUrl: 'data:image/png;base64,ZXhhbXBsZQ==', ...picker }, effects.analyzeIdentityImage, 200, 'post'],
];
const workflows = [
  ...operations.map(([path, body, effect]) => ['post', `/api/digital-twin/${path}`, body, effect, 200]),
  ...writes.map(([path, body, effect, status, method]) => [method, `/api/digital-twin/${path}`, body, effect, status]),
];
beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('Digital Twin writes and process-capable AI behind the default-deny gate (#10671, #16114)', () => {
  it('refuses a remote caller before any effect', async () => {
    const [path, body, effect] = operations[0];
    await expectRemoteRefusal(mounts, ['post', `/api/digital-twin/${path}`, body, effect]);
    const [writePath, writeBody, writeEffect, , method] = writes[0];
    await expectRemoteRefusal(mounts, [method, `/api/digital-twin/${writePath}`, writeBody, writeEffect]);
  });

  it('still runs every AI operation and document write for a local operator and an agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows });
    expect(effects.analyzeWritingSamples).toHaveBeenLastCalledWith(['Example writing sample'], picker.providerId, picker.model);
  });
});

const readWorkflows = [
  ['get', '/api/digital-twin', undefined, privateReads.status, 200],
  ['get', '/api/digital-twin/snapshots', undefined, privateReads.listSnapshots, 200],
  ['get', `/api/digital-twin/snapshots/${personaId}`, undefined, privateReads.getSnapshot, 200],
  ['get', '/api/digital-twin/tests/history', undefined, effects.getTestHistory, 200],
  ['get', '/api/legacy-export/preview', undefined, privateReads.previewLegacyExport, 200],
];

describe('Digital Twin and legacy export private reads', () => {
  it('requires operator authority before reading private records', async () => {
    for (const workflow of readWorkflows) await expectRemoteRefusal(mounts, workflow);
  });

  it('allows loopback access and authenticated owner and agent sessions', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: readWorkflows });

    const { createSession } = await import('../services/auth.js');
    const owner = await createSession();
    const app = await hostControlApp(REMOTE_ADDRESS, mounts);
    for (const workflow of readWorkflows) {
      const response = await callRoute(app, workflow, { Cookie: `portos_auth=${owner.token}` });
      expect(response.status, workflow[1]).toBe(200);
    }
  });
});
