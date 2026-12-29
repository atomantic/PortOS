import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterAll, describe, it, expect, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { PERSISTENT_MIND_ID } from '../lib/persistent/persistentMindTrajectory.js';

const memoryMock = vi.hoisted(() => ({ getMemories: vi.fn(async () => ({ total: 0, memories: [] })), peekMemories: vi.fn(async () => []), getBrainMemoryLinks: vi.fn(async () => ({})) }));
vi.mock('./memory/memoryBackend.js', async (original) => ({ ...(await original()), ...memoryMock }));
// The gather step reads and seeds the digital-twin stores; keep it off the checkout's data/.
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('legacy-export-test-'),
}));
afterAll(cleanupTempDataRoots);

import {
  redactSecrets,
  buildBundleFiles,
  buildManifest,
  buildLegacyZip,
  buildLegacyPdf,
  previewLegacyExport,
  getSectionKeys,
  HEALTH_METRICS,
} from './legacyExport.js';
import { normalizeXmlRecord } from './appleHealthXml.js';
import { parseZip } from '../lib/zipStream.js';
import { pdfSnapshot, summarizePdf } from '../test/pdfStructure.js';

// Round-trip a zip Buffer through the production parser → { path: Buffer }.
function unzip(zipBuf) {
  return new Promise((resolve, reject) => {
    const entryPromises = [];
    const parser = parseZip();
    parser.on('entry', (entry) => {
      entryPromises.push(new Promise((res) => {
        const chunks = [];
        const sink = new Writable({ write(chunk, _, cb) { chunks.push(chunk); cb(); } });
        sink.on('finish', () => res({ path: entry.path, data: Buffer.concat(chunks) }));
        entry.pipe(sink);
      }));
    });
    parser.on('close', () => Promise.all(entryPromises).then(
      (entries) => resolve(Object.fromEntries(entries.map(e => [e.path, e.data]))),
      reject,
    ));
    parser.on('error', reject);
    Readable.from([zipBuf]).pipe(parser);
  });
}

// A representative gathered-data object — exercises every section.
function sampleData() {
  return {
    twinPrompt: '# Twin\nYou are helping someone.',
    claudeMd: '# Soul\n',
    stories: [{ id: 's1', themeId: 'childhood', themeLabel: 'Childhood', promptText: 'Earliest memory?', content: 'A summer.', createdAt: '2020-01-01' }],
    genome: { uploaded: true, snpCount: 600000, markerCount: 42 },
    taste: { sections: [{ id: 'music', label: 'Music', status: 'completed', summary: 'Loves jazz.' }, { id: 'film', label: 'Film', status: 'in_progress', summary: null }] },
    chronotype: { type: 'Lion', confidence: 0.8 },
    longevity: { confidence: 0.5, lifeExpectancy: { baseline: 78, adjusted: 90 } },
    traits: { bigFive: { O: 0.8, C: 0.6 }, valuesHierarchy: [{ value: 'Curiosity', priority: 1 }], communicationProfile: { formality: 4, verbosity: 6, emojiUsage: 'rare' } },
    brain: {
      people: [{ id: 'p1', name: 'Ada', context: 'A friend.', followUps: [], tags: [] }],
      projects: [{ id: 'pr1', name: 'PortOS', status: 'active', nextAction: 'Ship it.', notes: 'Personal OS.', tags: ['code'] }],
      ideas: [], journals: [{ id: 'j1', title: 'Day 1', content: 'Started.' }], links: [],
    },
    memories: [{ id: 'm1', category: 'work', summary: 'Shipped a feature.' }],
    goals: [{ id: 'g1', title: 'Write a book', status: 'active', progress: 30, description: 'A novel.',
      milestones: [{ id: 'ms1', title: 'Outline', completedAt: '2024-05-01T00:00:00Z' }] }],
    health: { resting_heart_rate: { value: 58, date: '2026-06-10' } },
    personas: [], accounts: [],
  };
}

describe('redactSecrets', () => {
  it('masks an OpenAI-style key', () => {
    expect(redactSecrets('key sk-abcdefghijklmnopqrstuvwxyz012345')).toContain('[REDACTED]');
  });
  it('masks a GitHub PAT', () => {
    expect(redactSecrets('ghp_0123456789abcdefghijklmnopqrstuvwx')).toBe('[REDACTED]');
  });
  it('masks a quoted password/secret assignment', () => {
    expect(redactSecrets('"password": "hunter2hunter2"')).toContain('[REDACTED]');
    expect(redactSecrets('"password": "hunter2hunter2"')).not.toContain('hunter2');
    expect(redactSecrets("api_key='abcdef123456'")).not.toContain('abcdef123456');
  });
  it('masks a PEM private-key block', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEv...base64...\n-----END PRIVATE KEY-----';
    expect(redactSecrets(pem)).toBe('[REDACTED PRIVATE KEY]');
  });
  it('does NOT mangle free-text prose that mentions secret/password words', () => {
    // Regression for the tightened quoted-value rule — these are autobiography/journal
    // sentences, not config, and must survive verbatim.
    for (const prose of [
      'My biggest secret: I never learned to swim properly.',
      'The secret: always be kind to strangers.',
      'password = freedom, in my philosophy of life.',
    ]) {
      expect(redactSecrets(prose)).toBe(prose);
    }
  });
  it('leaves ordinary prose untouched', () => {
    const prose = 'I grew up near the ocean and loved skateboarding.';
    expect(redactSecrets(prose)).toBe(prose);
  });
  it('passes through non-strings', () => {
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets(42)).toBe(42);
  });
});

describe('buildBundleFiles', () => {
  it('prints each taste section that has a summary, also a reopened one, and no empty heading', () => {
    const sections = [
      { label: 'Music', status: 'completed', summary: 'Loves jazz.' },
      { label: 'Film', status: 'completed', summary: null },
      { label: 'Food', status: 'in_progress', summary: 'Likes it spicy.' },
    ];
    const profile = buildBundleFiles({ ...sampleData(), taste: { sections } }).files.find(f => f.name === 'identity/profile.md').data.toString();
    expect(profile).toContain('### Music\n\n\nLoves jazz.');
    expect(profile).toContain('### Food\n\n\nLikes it spicy.');
    expect(profile).not.toContain('Film');
  });

  it('includes every present section with no filter', () => {
    const { files, sections } = buildBundleFiles(sampleData());
    const names = files.map(f => f.name);
    expect(names).toContain('identity/digital-twin-prompt.md');
    expect(names).toContain('autobiography/autobiography.md');
    expect(names).toContain('brain/people.md');
    expect(names).toContain('brain/memories.md');
    expect(names).toContain('goals/goals.md');
    expect(names).toContain('decisions/key-decisions.md');
    expect(names).toContain('health/health-summary.md');
    expect(sections.health.present).toBe(true);
    expect(sections.brain.memories).toBe(1);
  });

  it('prints the saved fields of people, projects, ideas and links, masking secrets', () => {
    const token = 'ghp_0123456789abcdefghijklmnopqrstuvwx';
    const data = sampleData();
    data.brain = {
      people: [{ id: 'p1', name: 'Ada', context: `Met at school ${token}`, followUps: ['Send the book', token] }],
      projects: [{ id: 'pr1', name: 'Garden', status: 'waiting', nextAction: `Order seeds ${token}` }],
      ideas: [{ id: 'i1', title: 'Kite', status: 'someday', oneLiner: `A kite ${token}` }],
      journals: [],
      links: [
        { id: 'l1', title: 'Docs', url: `https://example.test/a_(b)?k=${token}`, note: `Read ${token}` },
        { id: 'l2', title: 'Bare' },
      ],
    };
    const { files } = buildBundleFiles(data);
    const md = (name) => String(files.find((f) => f.name === `brain/${name}.md`).data);

    expect(md('people')).toContain('**Context**: Met at school [REDACTED]');
    expect(md('people')).toContain('**Follow-ups**:\n\n- Send the book\n- [REDACTED]');
    expect(md('projects')).toContain('**Status**: waiting\n\n**Next action**: Order seeds [REDACTED]');
    expect(md('ideas')).toContain('**Status**: someday\n\n**In one line**: A kite [REDACTED]');
    expect(md('links')).toContain('**Address**: <https://example.test/a_(b)?k=[REDACTED]>\n\n**Note**: Read [REDACTED]');
    // A record without the fields gets no empty labels.
    expect(md('links').split('## Bare')[1].trim()).toBe('');
  });

  it('honors a section filter', () => {
    const { files, sections } = buildBundleFiles(sampleData(), { sections: ['goals'] });
    const names = files.map(f => f.name);
    expect(names).toContain('goals/goals.md');
    expect(names.some(n => n.startsWith('autobiography/'))).toBe(false);
    // present is still reported true even when excluded from this bundle
    expect(sections.autobiography.present).toBe(true);
    expect(sections.autobiography.included).toBe(false);
    expect(sections.goals.included).toBe(true);
  });

  it('stamps each section with its human label so the UI need not duplicate a key→label map', () => {
    const { sections } = buildBundleFiles(sampleData());
    expect(sections.identity.label).toBe('Identity & Values');
    expect(sections.goals.label).toBe('Goals & Milestones');
    // Labels are present even for absent sections (driven off the descriptor, not data).
    const empty = { twinPrompt: '', claudeMd: '', stories: [], genome: { uploaded: false },
      taste: { sections: [] }, chronotype: null, longevity: null, traits: null,
      brain: { people: [], projects: [], ideas: [], journals: [], links: [] },
      memories: [], goals: [], health: {}, personas: [], accounts: [] };
    expect(buildBundleFiles(empty).sections.health.label).toBe('Health Summary');
  });

  it('leaves the Longevity section out of the profile for a default record (#26659)', () => {
    const profileOf = (longevity) => buildBundleFiles({ ...sampleData(), longevity }).files
      .find((f) => f.name === 'identity/profile.md').data.toString();
    const defaultRecord = { derivedAt: '2026-01-01T00:00:00.000Z', confidence: 0, timeHorizons: null, lifeExpectancy: { baseline: 78.5, adjusted: 78.5 } };
    expect(profileOf(defaultRecord)).not.toContain('## Longevity');
    expect(profileOf({ ...defaultRecord, confidence: 0.4 })).toContain('## Longevity');
    expect(profileOf({ ...defaultRecord, timeHorizons: { yearsRemaining: 40 } })).toContain('## Longevity');
  });

  it('marks absent sections present:false and emits no files for them', () => {
    const empty = { twinPrompt: '', claudeMd: '', stories: [], genome: { uploaded: false },
      taste: { sections: [] }, chronotype: null, longevity: null, traits: null,
      brain: { people: [], projects: [], ideas: [], journals: [], links: [] },
      memories: [], goals: [], health: {}, personas: [], accounts: [] };
    const { files, sections } = buildBundleFiles(empty);
    expect(sections.autobiography.present).toBe(false);
    expect(sections.health.present).toBe(false);
    expect(files.some(f => f.name.startsWith('autobiography/'))).toBe(false);
  });

  it('redacts secrets pasted into brain content — in BOTH the Markdown and the JSON mirror', () => {
    const d = sampleData();
    d.brain.journals[0].content = 'token ghp_0123456789abcdefghijklmnopqrstuvwx end';
    const { files } = buildBundleFiles(d);
    const journal = files.find(f => f.name === 'brain/journals.md');
    expect(journal.data.toString()).toContain('[REDACTED]');
    expect(journal.data.toString()).not.toContain('ghp_0123');
    // The machine-readable mirror must not leak it either (review finding).
    const brainJson = files.find(f => f.name === 'data/brain.json');
    expect(brainJson.data.toString()).toContain('[REDACTED]');
    expect(brainJson.data.toString()).not.toContain('ghp_0123');
  });

  it('surfaces HRV stored under the canonical sdnn key', () => {
    const d = sampleData();
    d.health.heart_rate_variability_sdnn = { value: 45, date: '2026-06-11' };
    const { files, sections } = buildBundleFiles(d);
    expect(sections.health.metrics).toBeGreaterThanOrEqual(2);
    const health = files.find(f => f.name === 'health/health-summary.md');
    expect(health.data.toString()).toMatch(/Heart rate variability.*45/);
  });

  it('includes a health source caveat', () => {
    const { files } = buildBundleFiles(sampleData());
    const health = files.find(f => f.name === 'health/health-summary.md');
    expect(health.data.toString()).toMatch(/not a verified medical record/i);
    expect(health.data.toString()).toContain('last sync 2026-06-10');
  });
});

describe('key decisions section (enriched derivation)', () => {
  // Helper: read the rendered decisions Markdown for a gathered-data object.
  function decisionsMd(d) {
    return buildBundleFiles(d).files.find(f => f.name === 'decisions/key-decisions.md')?.data.toString() || '';
  }

  it('derives decisions from completed goals, milestones, AND decision-tagged brain entries', () => {
    const d = sampleData();
    d.goals = [
      { id: 'g1', title: 'Move to the coast', status: 'completed', description: 'Relocated in 2023.', completedDate: '2023-08-01', updatedAt: '2024-01-01T00:00:00Z' },
      { id: 'g2', title: 'Write a book', status: 'active',
        milestones: [{ id: 'ms1', title: 'Finish the outline', completedAt: '2024-05-01T00:00:00Z' }] },
    ];
    d.brain.ideas = [{ id: 'i1', title: 'Decision: leave the startup', content: 'Chose independence over equity.', tags: ['decision'] }];
    d.brain.journals = [{ id: 'j1', title: 'A normal day', content: 'Nothing notable.' }];
    const md = decisionsMd(d);
    expect(md).toContain('**Move to the coast** — Relocated in 2023. _(2023-08-01)_'); // completed goal
    expect(md).toContain('Finish the outline');       // completed milestone
    expect(md).toContain('Decision: leave the startup'); // tagged brain entry
    expect(md).not.toContain('A normal day');         // untagged brain entry excluded
  });

  it('matches a decision token in tags OR the title (case-insensitive)', () => {
    const d = sampleData();
    d.goals = [];
    d.brain.projects = [{ id: 'p1', title: 'The big PIVOT', content: 'Switched markets.' }];
    d.brain.ideas = [{ id: 'i2', title: 'untitled', content: 'x', tags: ['CHOICE'] }];
    const md = decisionsMd(d);
    expect(md).toContain('The big PIVOT');
    expect(md).toContain('untitled');
  });

  it('counts derived decisions and reports the section absent when there are none', () => {
    const d = sampleData();
    d.goals = [];
    d.brain = { people: [], projects: [], ideas: [], journals: [], links: [] };
    const { sections } = buildBundleFiles(d);
    expect(sections.decisions.present).toBe(false);
    const withOne = sampleData(); // has one completed milestone
    withOne.brain = { people: [], projects: [], ideas: [], journals: [], links: [] };
    withOne.goals = [{ id: 'g', title: 'G', status: 'active', milestones: [{ id: 'm', title: 'Did it', completedAt: '2024-01-01' }] }];
    expect(buildBundleFiles(withOne).sections.decisions.decisions).toBe(1);
  });

  it('truncates a long brain-entry body to a one-line digest', () => {
    const d = sampleData();
    d.goals = [];
    d.brain.journals = [{ id: 'j', title: 'Decision', content: 'word '.repeat(200) }];
    const md = decisionsMd(d);
    expect(md).toContain('…');
    // No raw newline run from the body — it's collapsed to one line.
    const decisionLine = md.split('\n').find(l => l.startsWith('- **Decision**'));
    expect(decisionLine.length).toBeLessThan(360);
  });

  it('redacts secrets pasted into a decision-tagged brain entry', () => {
    const d = sampleData();
    d.goals = [];
    d.brain.ideas = [{ id: 'i', title: 'Decision', content: 'key ghp_0123456789abcdefghijklmnopqrstuvwx', tags: ['decision'] }];
    const md = decisionsMd(d);
    expect(md).toContain('[REDACTED]');
    expect(md).not.toContain('ghp_0123');
  });

  it('redacts BEFORE truncating so a secret near the 280-char clip boundary cannot leak partially', () => {
    // Pad so the token straddles the truncation point — redact-after-truncate
    // would clip the token below the regex min-length and leak a `ghp_…` prefix.
    const d = sampleData();
    d.goals = [];
    const padding = 'context '.repeat(34); // ~272 chars before the token
    d.brain.journals = [{ id: 'j', title: 'Decision', content: `${padding}ghp_0123456789abcdefghijklmnopqrstuvwx tail`, tags: ['decision'] }];
    const md = decisionsMd(d);
    expect(md).not.toContain('ghp_0123');
  });
});

describe('identity.json genome minimization', () => {
  it('drops raw SNP markers, upload filename and marker maps from data/identity.json', () => {
    const data = sampleData();
    data.genome = { uploaded: true, uploadedAt: 'x', filename: 'Jane-Doe-23andme.txt', snpCount: 5, build: '37', markerCount: 1,
      statusCounts: { concern: 1 }, lastScanAt: 'y', savedMarkers: { rs123: { genotype: 'AG', notes: 'SECRETNOTE' } } };
    data.chronotype = { type: 'Lion', geneticMarkers: { rs1: 'AA' }, caffeineMarkers: { rs2: 'CC' } };
    data.longevity = { confidence: 0.5, lifeExpectancy: { baseline: 78, adjusted: 90 }, longevityMarkers: { rs3: 'GG' }, cardiovascularMarkers: { rs4: 'TT' } };
    const { files } = buildBundleFiles(data);
    const json = files.find((f) => f.name === 'data/identity.json').data.toString();
    for (const leak of ['Jane-Doe', 'rs123', 'SECRETNOTE', 'rs1', 'rs2', 'rs3', 'rs4', 'savedMarkers']) expect(json).not.toContain(leak);
    expect(JSON.parse(json).genome).toMatchObject({ uploaded: true, snpCount: 5, markerCount: 1 });
    expect(JSON.parse(json).longevity.lifeExpectancy.adjusted).toBe(90);
  });
});

it('leaves the markers that the genome file does not hold out of the count (#26794)', () => {
  const data = sampleData();
  data.genome = { uploaded: true, snpCount: 5, markerCount: 10, statusCounts: { typical: 7, not_found: 3 } };
  expect(buildBundleFiles(data).files.map(({ data: text }) => String(text)).join('\n')).toContain('**Markers tracked**: 7');
});

describe('personas and social accounts (#26827)', () => {
  const personas = [{ id: 'p1', name: 'Family', description: 'At home', instructions: 'Speak softly.', traitAdjustments: { formality: -3 } }];
  const accounts = [{ id: 'a1', platform: 'bluesky', username: 'example', displayName: 'Example Person', url: 'https://bsky.app/profile/example', bio: 'Paints boats.', notes: 'token: "abcdef123456"' }];

  it('are in the bundle as Markdown and JSON, masking secrets', () => {
    const { files, sections } = buildBundleFiles({ ...sampleData(), personas, accounts });
    const text = Object.fromEntries(files.map((f) => [f.name, f.data.toString()]));
    expect(text['personas/personas.md']).toMatch(/## Family\n\nAt home\n\nSpeak softly\.\n\n\*\*Voice\*\*: .*formal/);
    expect(JSON.parse(text['data/personas.json'])).toEqual(personas);
    expect(text['accounts/social-accounts.md']).toContain('## Bluesky: example\n\n**Name**: Example Person\n\n**Address**: <https://bsky.app/profile/example>\n\nPaints boats.');
    expect(text['accounts/social-accounts.md'] + text['data/accounts.json']).not.toContain('abcdef123456');
    expect(sections).toMatchObject({ personas: { included: true, personas: 1 }, accounts: { included: true, accounts: 1 } });
  });

  it('are read from their stores, and the README lists what the bundle holds and leaves out', async () => {
    const { createPersona } = await import('./digitalTwin/digital-twin-personas.js');
    const { createAccount } = await import('./socialAccounts.js');
    await createPersona({ name: 'Family', instructions: 'Speak softly.' });
    await createAccount({ platform: 'github', username: 'example' });
    const readme = async (options) => (await unzip((await buildLegacyZip(options)).buffer))['README.md'].toString();
    const all = await readme({});
    expect(all).toMatch(/## What this bundle holds\n[^#]*- \*\*Personas\*\*: 1 personas\n- \*\*Social Accounts\*\*: 1 accounts\n/);
    expect(all).toMatch(/## Left out\n[^#]*- \*\*Life Stories\*\*: no data found\n/);
    expect(await readme({ sections: ['personas'] })).toMatch(/## Left out\n[^#]*- \*\*Social Accounts\*\*: not selected\n/);
  });
});

it('names in the README the sections that could not be read, and the preview marks them', async () => {
  memoryMock.getMemories.mockRejectedValue(new Error('database is down'));
  const readme = (await unzip((await buildLegacyZip({})).buffer))['README.md'].toString();
  const { sections } = await previewLegacyExport();
  memoryMock.getMemories.mockImplementation(async () => ({ total: 0, memories: [] }));
  expect(readme).toMatch(/- \*\*Brain & Memories\*\*: could not be read\n/);
  expect(readme).toMatch(/- \*\*Life Stories\*\*: no data found\n/);
  expect(sections.brain).toMatchObject({ present: false, unread: true });
  // Without any data, nothing else is reported as unreadable.
  expect(Object.keys(sections).filter((key) => sections[key].unread)).toEqual(['brain', 'decisions']);
});

it('lists each goal that it counts, also an abandoned one', () => {
  const goals = [{ id: 'g1', title: 'Write a book', status: 'active', progress: 30 }, { id: 'g2', title: 'Learn the harp', status: 'abandoned', progress: 10 }];
  const text = buildBundleFiles({ ...sampleData(), goals }).files.find((f) => f.name === 'goals/goals.md').data.toString();
  expect(text).toContain('2 goals');
  expect(text).toContain('## Learn the harp [abandoned]');
});

describe('buildManifest', () => {
  it('hashes every file with a SHA-256 and stamps kind/schemaVersion', () => {
    const { files, sections } = buildBundleFiles(sampleData());
    const manifest = buildManifest(files, { sections, portosVersion: '1.2.3', generatedAt: '2026-06-18T00:00:00Z' });
    expect(manifest.kind).toBe('portos-legacy-export');
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.fileCount).toBe(files.length);
    expect(manifest).not.toHaveProperty('host');
    for (const name of Object.keys(manifest.files)) {
      expect(manifest.files[name]).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('buildLegacyZip', () => {
  it('produces a valid zip that unzips to README + manifest + section files', async () => {
    // gatherLegacyData runs against the live (test) backends; each source is
    // catch-guarded, so the bundle is built regardless of what data exists.
    const { buffer, manifest } = await buildLegacyZip({});
    const entries = await unzip(buffer);
    expect(entries['README.md'].toString()).toMatch(/Privacy notice/);
    expect(entries['manifest.json']).toBeDefined();
    const parsed = JSON.parse(entries['manifest.json'].toString());
    expect(parsed.kind).toBe('portos-legacy-export');
    expect(parsed.fileCount).toBe(manifest.fileCount);
    // Every manifest-listed file (except manifest.json itself) is in the zip.
    for (const name of Object.keys(parsed.files)) {
      expect(entries[name]).toBeDefined();
    }
  });

  it('emits legacy-export socket events when io is provided', async () => {
    const events = [];
    const io = recordingOperatorIo((e, p) => events.push([e, p]));
    await buildLegacyZip({ io });
    expect(events.map(e => e[0])).toEqual(
      expect.arrayContaining(['legacy-export:started', 'legacy-export:progress', 'legacy-export:completed']),
    );
  });
});

describe('buildManifest pdf flag', () => {
  it('defaults pdf.included false with no pdf file entry', () => {
    const { files, sections } = buildBundleFiles(sampleData());
    const manifest = buildManifest(files, { sections, portosVersion: '1.0.0', generatedAt: '2026-06-18T00:00:00Z' });
    expect(manifest.pdf.included).toBe(false);
    expect(manifest.pdf.file).toBeUndefined();
  });

  it('records pdf.included + file name when pdfIncluded is true', () => {
    const { files, sections } = buildBundleFiles(sampleData());
    const manifest = buildManifest(files, { sections, portosVersion: '1.0.0', generatedAt: '2026-06-18T00:00:00Z', pdfIncluded: true });
    expect(manifest.pdf.included).toBe(true);
    expect(manifest.pdf.file).toBe('legacy-portrait.pdf');
  });
});

describe('buildLegacyPdf', () => {
  it('renders a non-empty multi-page PDF from the section Markdown', async () => {
    const { files } = buildBundleFiles(sampleData());
    const contentFiles = [{ name: 'README.md', data: Buffer.from('# PortOS Legacy Export\n\nPrivacy notice.') }, ...files];
    const { bytes, pageCount } = await buildLegacyPdf(contentFiles, { portosVersion: '1.2.3', generatedAt: '2026-06-18T12:00:00Z' });
    expect(bytes.length).toBeGreaterThan(0);
    // Title page + one page per Markdown file (each starts on a fresh page).
    const mdCount = contentFiles.filter(f => f.name.endsWith('.md')).length;
    expect(pageCount).toBeGreaterThanOrEqual(1 + mdCount);
    // PDF magic header.
    expect(Buffer.from(bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
  });

  it('prepares WinAnsi text while retaining legacy emoji stripping', async () => {
    const contentFiles = [{ name: 'identity/profile.md', data: Buffer.from('# Health\n\n- **VO₂ max**: 52 — “great” … ⚠️') }];
    const { bytes, textSubstitutions } = await buildLegacyPdf(contentFiles, {});
    expect(summarizePdf(bytes).pages.at(-1).runs.at(-1)).toContain('"- VO2 max: 52 — “great” …"');
    expect(textSubstitutions).toEqual({ total: 1, characters: [{ character: '₂', count: 1 }] });
  });

  it('strips control bytes WinAnsi cannot encode (NUL, VT, ESC, DEL, C1) instead of printing them', async () => {
    // Stray control chars pasted into free-text identity content (a note, a
    // journal) are not WinAnsi characters (0x00–0x1F / 0x7F / 0x80–0x9F, even
    // though they're ≤ 0xFF); the writer would show each as "?".
    const dirty = 'before\x00\x0B\x1B\x7F\x9Dafter and a\ttab';
    const contentFiles = [{ name: 'brain/journals.md', data: Buffer.from(`# Journal\n\n${dirty}\n`) }];
    const { bytes, pageCount } = await buildLegacyPdf(contentFiles, {});
    expect(pageCount).toBeGreaterThanOrEqual(2);
    const journal = summarizePdf(bytes).pages.at(-1).runs;
    expect(journal.at(-1)).toMatch(/"beforeafter and a tab"$/);
  });
});

describe('buildLegacyPdf — rendered parity', () => {
  // Originally recorded from @cantoo/pdf-lib (#20675) and updated for shared
  // WinAnsi preparation (#21299). Exercises headings, bullets, quotes, wrapping
  // and pagination with the same Markdown the bundle ships.
  it('matches the recorded layout of the rendered portrait', async () => {
    const { files } = buildBundleFiles(sampleData());
    const longLine = Array.from({ length: 40 }, (_, i) => `Waypoint ${i + 1}: AVATAR “Yonder” — To Ta Te.`).join(' ');
    const rich = [
      '# Field Notes — “Volume II”', '', '## Kerning & Wrapping', '', longLine, '',
      '### Deeper heading', '#### Deepest heading', '', '> A quoted line that the reader should see in grey.',
      '- plain bullet with **bold** and *italic* and `code`', '* [x] finished task', '- [ ] open task',
      '', `See https://example.com/${'very-long-path-segment-'.repeat(12)}end for details.`,
      '', 'VO₂ max 52 · resting • 58 bpm ✅ ⚠️ ⚡ … and\tthen\u0007some\u001bcontrol\u0085bytes',
      ...Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long journal entry that keeps the page break honest.`),
    ].join('\n');
    const contentFiles = [
      { name: 'README.md', data: Buffer.from('# PortOS Legacy Export\n\nPrivacy notice.') },
      ...files,
      { name: 'brain/field-notes.md', data: Buffer.from(rich) },
    ];
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-29T10:00:00Z') });
    try {
      const { bytes } = await buildLegacyPdf(contentFiles, { portosVersion: '1.2.3', generatedAt: '2026-06-18T12:00:00Z' });
      await expect(pdfSnapshot(bytes)).toMatchFileSnapshot('./__snapshots__/legacyExport.parity.json');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildLegacyPdf with a large bundle', () => {
  it('lets other work run while it is made', async () => {
    const paragraph = 'The lamplighter counted steps along the harbor wall while the tide answered twice. '.repeat(5);
    const data = Buffer.from(Array.from({ length: 3000 }, () => paragraph).join('\n\n'));
    let turns = 0;
    let timer = setImmediate(function tick() { turns += 1; timer = setImmediate(tick); });
    const { pageCount } = await buildLegacyPdf([{ name: 'brain/memories.md', data }]);
    clearImmediate(timer);
    expect(pageCount).toBeGreaterThan(200);
    expect(turns).toBeGreaterThan(3);
  });
});

describe('buildLegacyZip includePdf', () => {
  it('adds a non-empty legacy-portrait.pdf and reflects it in the manifest', async () => {
    const { buffer, manifest } = await buildLegacyZip({ includePdf: true });
    expect(manifest.pdf.included).toBe(true);
    expect(manifest.pdf.file).toBe('legacy-portrait.pdf');
    expect(manifest.files['legacy-portrait.pdf']).toMatch(/^[0-9a-f]{64}$/);
    const entries = await unzip(buffer);
    expect(entries['legacy-portrait.pdf']).toBeDefined();
    expect(entries['legacy-portrait.pdf'].length).toBeGreaterThan(0);
    expect(entries['legacy-portrait.pdf'].subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('omits the PDF by default and leaves manifest pdf.included false', async () => {
    const { buffer, manifest } = await buildLegacyZip({});
    expect(manifest.pdf.included).toBe(false);
    const entries = await unzip(buffer);
    expect(entries['legacy-portrait.pdf']).toBeUndefined();
  });
});

describe('health summary from stored day files', () => {
  it('holds the body mass and the whole day of steps', async () => {
    const dir = join(lazyTempDataRoot('legacy-export-test-'), 'health');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '2026-05-01.json'), JSON.stringify({ date: '2026-05-01', metrics: {
      body_mass: [{ date: '2026-05-01 08:00:00', qty: 150 }],
      step_count: [{ date: '2026-05-01 08:00:00', qty: 3000 }, { date: '2026-05-01 09:00:00', qty: 40 }],
    } }));
    const { buffer } = await buildLegacyZip({ sections: ['health'] });
    await rm(dir, { recursive: true });
    const summary = (await unzip(buffer))['health/health-summary.md'].toString();
    expect(summary).toContain('**Body mass**: 150');
    expect(summary).toContain('**Daily steps**: 3040');
  });

  it('asks only for names the Apple Health import writes', () => {
    const imported = ['RestingHeartRate', 'HeartRateVariabilitySDNN', 'BodyMass', 'StepCount', 'VO2Max'].map((type) => normalizeXmlRecord({
      attributes: { type: `HKQuantityTypeIdentifier${type}`, value: '1', startdate: '2026-05-01 08:00:00 +0000' },
    }).metricName);
    expect(HEALTH_METRICS.map(([name]) => name)).toEqual(imported);
  });
});

describe('previewLegacyExport', () => {
  it('returns section metadata and an estimated size without throwing', async () => {
    const preview = await previewLegacyExport();
    expect(preview).toHaveProperty('sections');
    expect(typeof preview.estimatedBytes).toBe('number');
    expect(preview.fileCount).toBeGreaterThanOrEqual(2); // README + manifest at minimum
  });

  it('reports sizeWarning null for a normal-sized bundle', async () => {
    // The test backends hold little data, so the estimate is well under the cap.
    const preview = await previewLegacyExport();
    expect(preview.sizeWarning).toBeNull();
  });
});

describe('getSectionKeys', () => {
  it('lists the known sections', () => {
    expect(getSectionKeys()).toEqual(['identity', 'personas', 'accounts', 'autobiography', 'brain', 'goals', 'decisions', 'health']);
  });
});

describe('gatherLegacyData memories', () => {
  it('writes whole texts, not the summaries of the list or the preview of a long imported conversation', async () => {
    const { importConversations, parseExport } = await import('./chatgptImport.js');
    const story = Array.from({ length: 400 }, (_, n) => `Paragraph ${n + 1} of an invented story about a lighthouse.`).join('\n\n');
    const { results: [{ memoryId }] } = await importConversations(parseExport([{
      id: 'lighthouse', title: 'Lighthouse', create_time: 1, update_time: 2, current_node: 'a',
      mapping: { a: { id: 'a', parent: null, children: [], message: { id: 'a', author: { role: 'user' }, content: { content_type: 'text', parts: [story] } } } },
    }]));
    memoryMock.getBrainMemoryLinks.mockResolvedValueOnce({ [`memories:${memoryId}`]: 'm1' });
    memoryMock.getMemories.mockResolvedValueOnce({ total: 2, memories: [
      { id: 'm1', summary: 'Lighthouse…', tags: [] }, { id: 'm2', summary: 'A note…', tags: [] },
    ] });
    memoryMock.peekMemories.mockResolvedValueOnce([
      { id: 'm1', content: story.slice(0, 5000) }, { id: 'm2', content: 'A note with a first line.\n\nAnd a second paragraph.' },
    ]);

    const { gatherLegacyData } = await import('./legacyExport.js');
    const { files } = buildBundleFiles(await gatherLegacyData());

    const { memories } = JSON.parse(files.find((f) => f.name === 'data/brain.json').data.toString());
    expect(memories.find((m) => m.id === 'm1').content).toContain(story);
    expect(memories.find((m) => m.id === 'm2').content).toBe('A note with a first line.\n\nAnd a second paragraph.');
    const markdown = files.find((f) => f.name === 'brain/memories.md').data.toString();
    expect(markdown).toContain('- A note with a first line.\n\n  And a second paragraph.');
    expect(markdown).toContain('Paragraph 400 of an invented story');
  });

  it('says in the bundle when the full text of a conversation is not on this machine', async () => {
    const { importConversations, parseExport } = await import('./chatgptImport.js');
    const { PATHS } = await import('../lib/paths.js');
    const { results: [{ memoryId, archiveName }] } = await importConversations(parseExport([{
      id: 'gone', title: 'Gone', create_time: 1, update_time: 2, current_node: 'a',
      mapping: { a: { id: 'a', parent: null, children: [], message: { id: 'a', author: { role: 'user' }, content: { parts: ['A long tale. '.repeat(1000)] } } } },
    }]));
    await rm(join(PATHS.brain, 'imports', 'chatgpt', archiveName));
    memoryMock.getBrainMemoryLinks.mockResolvedValueOnce({ [`memories:${memoryId}`]: 'm1' });
    memoryMock.getMemories.mockResolvedValueOnce({ total: 1, memories: [{ id: 'm1', summary: 'A long tale…', tags: [] }] });
    memoryMock.peekMemories.mockResolvedValueOnce([{ id: 'm1', content: 'A long tale…' }]);

    const entries = await unzip((await buildLegacyZip({})).buffer);
    expect(entries['README.md'].toString()).toMatch(/Not complete:\*\* 1 long imported conversation is missing a part/);
    expect(JSON.parse(entries['data/brain.json'].toString()).memories[0]).toMatchObject({ id: 'm1', incomplete: true });
  });

  it('counts the sections without reading a single full text', async () => {
    memoryMock.peekMemories.mockClear();
    memoryMock.getMemories.mockResolvedValueOnce({ total: 1, memories: [{ id: 'm1', summary: 'A note…', tags: [] }] });
    const { legacyExportSections } = await import('./legacyExport.js');
    expect((await legacyExportSections()).brain).toMatchObject({ present: true, memories: 1 });
    expect(memoryMock.peekMemories).not.toHaveBeenCalled();
  });

  it('reads via memoryBackend and excludes Persistent Mind private memories', async () => {
    memoryMock.getMemories.mockResolvedValueOnce({ total: 4, memories: [
      { id: 'm1', content: 'regular', tags: ['family'] },
      { id: 'm2', content: 'mind own', sourceAgentId: PERSISTENT_MIND_ID, tags: [] },
      { id: 'm3', content: 'core', tags: ['mind:core-identity'] },
      { id: 'm4', content: 'important', tags: ['mind:important'] },
    ] });
    const { gatherLegacyData } = await import('./legacyExport.js');
    const data = await gatherLegacyData();
    expect(data.memories.map((m) => m.id)).toEqual(['m1']);
    const { files } = buildBundleFiles(data);
    const brainJson = JSON.parse(files.find((f) => f.name === 'data/brain.json').data.toString());
    expect(brainJson.memories.map((m) => m.id)).toEqual(['m1']);
    expect(files.find((f) => f.name === 'brain/memories.md').data.toString()).not.toMatch(/mind own|core/);
  });
});
