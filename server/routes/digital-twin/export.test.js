import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable, Writable } from 'node:stream';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { parseZip } from '../../lib/zipStream.js';

// Route-level pin of the identity sections the Legacy Portrait and the Legacy
// Bundle build. The stored-data readers are stubbed with the shapes their
// WRITERS produce (digitalTwinSchemas traits, taste-questionnaire
// getTasteProfile, identity/longevity, autobiography saveStory), so a builder
// that reads a field the writer never stores shows up as a missing section.
const stored = vi.hoisted(() => ({
  traits: {
    bigFive: { O: 0.82, C: 0.4, E: 0.55, A: 0.7, N: 0.25 },
    valuesHierarchy: [
      { value: 'Honesty', priority: 2, description: 'Say the true thing.' },
      { value: 'Curiosity', priority: 1 },
    ],
    communicationProfile: { formality: 3, verbosity: 7, emojiUsage: 'rare', preferredTone: 'warm' },
    lastAnalyzed: '2026-01-01T00:00:00.000Z',
  },
  taste: {
    sections: [
      { id: 'music', label: 'Music', status: 'completed', summary: 'Prefers slow synth records.', progress: { percentage: 100 } },
      { id: 'film', label: 'Film', status: 'in_progress', summary: null, progress: { percentage: 40 } },
    ],
    completedCount: 1,
    totalSections: 2,
  },
  longevity: { derivedAt: '2026-01-01T00:00:00.000Z', confidence: 0.5, lifeExpectancy: { baseline: 79, adjusted: 86.5, longevityAdjustment: 5, cardiovascularAdjustment: 2.5 } },
  stories: [
    { id: 's1', promptId: 'childhood-1', themeId: 'childhood', themeLabel: 'Childhood', promptText: 'What did the street look like?', content: 'Gravel and long shadows.', wordCount: 4, createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 's2', promptId: 'custom', themeId: 'custom', themeLabel: 'Your Own Question', promptText: 'Which smell takes you home?', content: 'Cut grass.', wordCount: 2, createdAt: '2026-01-03T00:00:00.000Z' },
  ],
}));

vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('digital-twin-export-route-test-'),
}));
vi.mock('../../services/autobiography.js', async (original) => ({ ...(await original()), getStories: vi.fn(async () => stored.stories) }));
vi.mock('../../services/taste-questionnaire.js', async (original) => ({ ...(await original()), getTasteProfile: vi.fn(async () => stored.taste) }));
vi.mock('../../services/identity/longevity.js', async (original) => ({ ...(await original()), getLongevity: vi.fn(async () => stored.longevity) }));
vi.mock('../../services/digitalTwin/digital-twin-analysis.js', async (original) => ({ ...(await original()), getTraits: vi.fn(async () => stored.traits) }));
vi.mock('../../services/memory/memoryBackend.js', () => ({ getMemories: vi.fn(async () => ({ total: 0, memories: [] })) }));

afterAll(cleanupTempDataRoots);

import exportRouter from './export.js';
import { buildLegacyZip, previewLegacyExport } from '../../services/legacyExport.js';
import { updateChronotypeBehavioral } from '../../services/identity/chronotype.js';
import { createDocument } from '../../services/digitalTwin/digital-twin-documents.js';

function unzip(zipBuf) {
  return new Promise((resolve, reject) => {
    const pending = [];
    const parser = parseZip();
    parser.on('entry', (entry) => {
      pending.push(new Promise((res) => {
        const chunks = [];
        const sink = new Writable({ write(chunk, _, cb) { chunks.push(chunk); cb(); } });
        sink.on('finish', () => res([entry.path, Buffer.concat(chunks).toString()]));
        entry.pipe(sink);
      }));
    });
    parser.on('close', () => Promise.all(pending).then((entries) => resolve(Object.fromEntries(entries)), reject));
    parser.on('error', reject);
    Readable.from([zipBuf]).pipe(parser);
  });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/digital-twin', exportRouter);
  app.use(errorMiddleware);
  return app;
}

describe('POST /api/digital-twin/export', () => {
  beforeEach(() => vi.clearAllMocks());

  it('legacy_portrait renders personality, taste, longevity and each story with its question', async () => {
    const res = await request(makeApp()).post('/api/digital-twin/export').send({ format: 'legacy_portrait' });
    expect(res.status).toBe(200);
    const { content } = res.body;
    expect(content).toContain('## Personality Traits');
    expect(content).toContain('- **Openness**: 82/100');
    expect(content).toMatch(/- Curiosity\n- Honesty: Say the true thing\./);
    expect(content).toContain('- Formality: 3/10');
    expect(content).toContain('## Taste Profile');
    expect(content).toContain('Prefers slow synth records.');
    expect(content).not.toContain('### Film');
    expect(content).toContain('## Longevity');
    expect(content).toContain('**Estimated life expectancy**: 86.5 years');
    expect(content).toContain('**Baseline**: 79 years');
    expect(content).toContain('> *What did the street look like?*');
    expect(content).toContain('### Your Own Question');
    expect(content).toContain('> *Which smell takes you home?*');
    expect(content).not.toContain('undefined');
  });

  it('both exports name a chronotype only after the user saved a time (#26607)', async () => {
    const portrait = async () => (await request(makeApp()).post('/api/digital-twin/export').send({ format: 'legacy_portrait' })).body.content;
    const profile = async () => (await unzip((await buildLegacyZip({})).buffer))['identity/profile.md'];

    // The export itself reads, and so saves, the default record.
    expect(await portrait()).not.toContain('## Chronotype');
    expect(await profile()).not.toContain('## Chronotype');

    await updateChronotypeBehavioral({ preferredWakeTime: '08:00', preferredSleepTime: '23:00' });
    const content = await portrait();
    expect(content).toContain('**Type**: intermediate (30% confidence)');
    // The record the chronotype writer saves keeps its times in `recommendations`.
    expect(content).toContain('- Wake: 08:00 | Sleep: 23:00');
    expect(content).toContain('- Peak focus: 09:30–13:00');
    expect(await profile()).toContain('**Type**: intermediate (30% confidence)');
  });

  it('both exports name longevity only once the user has a birth date or a marker (#26659)', async () => {
    const portrait = async () => (await request(makeApp()).post('/api/digital-twin/export').send({ format: 'legacy_portrait' })).body.content;
    const profile = async () => (await unzip((await buildLegacyZip({})).buffer))['identity/profile.md'];
    const stated = stored.longevity;
    try {
      // The default derivation: the population average, no birth date, no markers.
      stored.longevity = { derivedAt: '2026-01-01T00:00:00.000Z', confidence: 0, timeHorizons: null, lifeExpectancy: { baseline: 78.5, adjusted: 78.5 } };
      expect(await portrait()).not.toContain('## Longevity');
      expect(await profile()).not.toContain('## Longevity');

      stored.longevity = { ...stored.longevity, timeHorizons: { yearsRemaining: 40 } };
      expect(await portrait()).toContain('## Longevity');
      expect(await profile()).toContain('## Longevity');
    } finally {
      stored.longevity = stated;
    }
  });

  it('individual returns files that each carry their content', async () => {
    // Written through the real document writer into the re-rooted temp data dir.
    await createDocument({ filename: 'EXAMPLE-VALUES.md', title: 'Example values', category: 'core', content: '# Example\n\nMade-up body text.\n', enabled: true, priority: 5 });
    const res = await request(makeApp()).post('/api/digital-twin/export').send({ format: 'individual' });
    expect(res.status).toBe(200);
    expect(res.body.format).toBe('individual');
    expect(res.body.files).toEqual([
      expect.objectContaining({ filename: 'EXAMPLE-VALUES.md', title: 'Example values', content: '# Example\n\nMade-up body text.\n' }),
    ]);
    expect(res.body).not.toHaveProperty('content');
  });
});

describe('Legacy Bundle identity sections', () => {
  it('buildLegacyZip writes personality, taste, longevity and each story question', async () => {
    const { buffer } = await buildLegacyZip({});
    const entries = await unzip(buffer);
    const profile = entries['identity/profile.md'];
    expect(profile).toContain('## Personality Traits');
    expect(profile).toContain('- **Openness**: 82/100');
    expect(profile).toContain('Prefers slow synth records.');
    expect(profile).toContain('**Estimated life expectancy**: 86.5 years');
    const autobiography = entries['autobiography/autobiography.md'];
    expect(autobiography).toContain('## Your Own Question');
    expect(autobiography).toContain('> *Which smell takes you home?*');
    expect(autobiography).toContain('> *What did the street look like?*');
  });

  it('the preview counts the stored traits', async () => {
    const preview = await previewLegacyExport();
    expect(preview.sections.identity.traits).toBe(7);
  });
});
