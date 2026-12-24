import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Mocks (declared before importing the module under test) ----
// Fixtures are deliberately synthetic — no live-instance identity data (per the
// repo's Sensitive Data policy, tests are treated as public artifacts).

const DOCS = {
  'SOUL.md': [
    '# Soul Document — Ada Lumen',
    '## Identity',
    '- **Name:** Ada Lumen',
    '- **Aliases:** lum | lumenaut',
    '- **Orientation:** Rationalist, tinkerer',
    '- **Primary Mode:** Builder, planner, tinkerer',
    '## Core Purpose',
    'Life is organized around building useful tools and durable artifacts.',
    '## Communication Preferences',
    '- No filler',
    '- Clarity over comfort',
    'Tone target:',
    '> Peer collaborator with sharp edges',
    '## Humor',
    '- dry',
    '- absurd',
    '## References',
    '- Example',
  ].join('\n'),
  'COMMUNICATION.md': [
    '# Communication Style',
    '### How do you prefer to receive critical feedback?',
    'direct',
  ].join('\n'),
  'PERSONALITY.md': [
    '# Personality Assessments',
    '### What is your Myers-Briggs type?',
    'INTP/ENTP',
  ].join('\n'),
  'COGNITIVE.md': [
    '# Cognitive Architecture',
    '## Reasoning Defaults',
    '- Decompose then test',
    '- Systems thinking',
    '## Epistemic Style',
    '- Demands mechanism',
  ].join('\n'),
  'TECHNICAL.md': [
    '# Technical Profile',
    '## Depth & Orientation',
    '- Senior engineer across web stacks',
    '- Thinks in systems',
    '## Building Philosophy',
    '- Tool-builder by default',
  ].join('\n'),
  'CREATIVE.md': [
    '# Creative Profile',
    '## Creative DNA',
    '- Genre gravity: sci-fi + puzzles',
    '- Worlds over vignettes',
  ].join('\n'),
  'VALUES.md': [
    '# Values',
    '### What are the top three values that guide your most important decisions?',
    'curiosity, craft, candor',
  ].join('\n'),
  'NON_NEGOTIABLES.md': [
    '# Non-Negotiables',
    '### What topic should your digital twin absolutely refuse to engage with?',
    'medical diagnosis',
  ].join('\n'),
};
const DEFAULT_DOCS = { ...DOCS };

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async (path) => {
    // Split on BOTH separators: the service joins DIGITAL_TWIN_DIR with
    // path.join, so on Windows this is '\twin\SOUL.md' and a '/'-only split
    // returns the whole string — every doc lookup then missed and the bio fell
    // back to its "no data yet" placeholders.
    const name = String(path).split(/[\\/]/).pop();
    if (DOCS[name] != null) return DOCS[name];
    throw new Error('ENOENT');
  }),
}));

vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true) }));

vi.mock('./digital-twin-helpers.js', () => ({
  DIGITAL_TWIN_DIR: '/twin',
  callProviderAI: vi.fn(),
}));

vi.mock('./digital-twin-meta.js', () => ({ loadMeta: vi.fn() }));
vi.mock('./digital-twin-analysis.js', () => ({ getTraits: vi.fn() }));
vi.mock('../identity/goals.js', () => ({ getGoals: vi.fn() }));
vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn() }));

import { buildAvatarBio, polishAvatarBio } from './digital-twin-avatar-bio.js';
import { loadMeta } from './digital-twin-meta.js';
import { getTraits } from './digital-twin-analysis.js';
import { getGoals } from '../identity/goals.js';
import { getProviderById } from '../provider/providers.js';
import { callProviderAI } from './digital-twin-helpers.js';

beforeEach(async () => {
  vi.clearAllMocks();
  for (const name of Object.keys(DOCS)) delete DOCS[name];
  Object.assign(DOCS, DEFAULT_DOCS);
  const fsp = await import('node:fs/promises');
  fsp.readFile.mockImplementation(async (path) => {
    const name = String(path).split(/[\\/]/).pop();
    if (DOCS[name] != null) return DOCS[name];
    throw new Error('ENOENT');
  });
  loadMeta.mockResolvedValue({ documents: [] }); // nothing explicitly disabled
  getTraits.mockResolvedValue(null);
  getGoals.mockResolvedValue({
    goals: [
      { title: 'Build a Useful Tool', status: 'active' },
      { title: 'Learn the Cello', status: 'active' },
      { title: 'Old Finished Thing', status: 'completed' },
    ],
  });
});

describe('buildAvatarBio', () => {
  it('names the most urgent goals first, then those without an urgency in their order (#26671)', async () => {
    getGoals.mockResolvedValue({
      goals: [
        { title: 'Someday A', status: 'active' },
        { title: 'Someday B', status: 'active', urgency: null },
        { title: 'Later', status: 'active', urgency: 0 },
        { title: 'Soon', status: 'active', urgency: 0.4 },
        { title: 'Now', status: 'active', urgency: 0.9 },
      ],
    });
    expect((await buildAvatarBio({ length: 'blurb' })).sections.whoIAm).toContain('Current goals: Now; Soon; Later.');
    expect((await buildAvatarBio()).sections.whoIAm).toContain('Current goals: Now; Soon; Later; Someday A; Someday B.');
  });

  it('assembles three grounded sections from twin documents', async () => {
    const bio = await buildAvatarBio();

    expect(bio.name).toBe('Ada Lumen');
    expect(bio.length).toBe('persona');
    expect(bio.combined).toContain('## Who I Am');
    expect(bio.combined).toContain('## How I Speak');
    expect(bio.combined).toContain('## What I Know');

    // WHO — identity + values + goals (completed goal excluded)
    expect(bio.sections.whoIAm).toContain('Ada Lumen');
    expect(bio.sections.whoIAm).toContain('curiosity, craft, candor');
    expect(bio.sections.whoIAm).toContain('Build a Useful Tool');
    expect(bio.sections.whoIAm).not.toContain('Old Finished Thing');

    // HOW — tone target + MBTI + feedback pref
    expect(bio.sections.howISpeak).toContain('Peer collaborator with sharp edges');
    expect(bio.sections.howISpeak).toContain('INTP/ENTP');
    expect(bio.sections.howISpeak.toLowerCase()).toContain('direct');

    // WHAT — technical + creative + reasoning
    expect(bio.sections.whatIKnow).toContain('Senior engineer');
    expect(bio.sections.whatIKnow.toLowerCase()).toContain('sci-fi');

    expect(bio.tokenEstimate).toBeGreaterThan(0);
  });

  it('reads the name from a file of the earlier wizard, and not its blank', async () => {
    DOCS['SOUL.md'] = '# Soul\n\n## Identity\n\n**Name**: Example Person\n';
    expect((await buildAvatarBio()).name).toBe('Example Person');
    DOCS['SOUL.md'] = '# Soul\n\n## Identity\n\n**Name**: Not specified\n';
    expect((await buildAvatarBio()).name).toBe('the user');
  });

  it('uses what the wizard and the Enrich tab write', async () => {
    for (const name of Object.keys(DOCS)) delete DOCS[name];
    DOCS['SOUL.md'] = [
      '# Soul Document', '## Identity', '**Name:** Example Person', '**Role:** Bridge engineer', '**One-liner:** I make heavy things light',
      '## Core Values', '1. **Honesty**', '2. **Patience**',
      '## Communication Style', '- **Preferred Tone**: Dry', '- **Feedback Preference**: Not specified', '- **Verbosity**: Concise',
      '## Non-Negotiables', '- **Boundary**: Flattery',
    ].join('\n');
    DOCS['COMMUNICATION.md'] = '# Communication\n\n### Disagreement\n\nI say it at once.\n\n### How direct are you?\n\nResponse: Very (5/5)\n';
    DOCS['VALUES.md'] = '# Values\n\n### Where I draw the line\n\nI keep my word.\n';
    DOCS['CAREER.md'] = '# Career & Skills\n\n### What I am known for\n\nI design footbridges.\n';
    const { sections } = await buildAvatarBio();
    expect(sections.whoIAm).toContain('Example Person — Bridge engineer.\n\nI make heavy things light.\n\nCore values: Honesty, Patience.\n\nI keep my word.\n\nBoundaries: Flattery.');
    expect(sections.howISpeak).toBe('Tone: Dry.\n\nI say it at once.\n\nVerbosity: Concise.');
    expect(sections.whatIKnow).toBe('I design footbridges.');
  });

  it('names the tone of the stored profile when SOUL.md states none', async () => {
    getTraits.mockResolvedValue({ communicationProfile: { preferredTone: 'Dry and direct' } });
    expect((await buildAvatarBio()).sections.howISpeak).toContain('Tone: Peer collaborator with sharp edges.');

    for (const name of Object.keys(DOCS)) delete DOCS[name];
    expect((await buildAvatarBio()).sections.howISpeak).toBe('Tone: Dry and direct.');
  });

  it('flags hasVoiceTraits false when no communication profile is stored', async () => {
    const bio = await buildAvatarBio();
    expect(bio.hasVoiceTraits).toBe(false);
    expect(bio.sections.howISpeak).not.toContain('Cadence:');
  });

  it('includes numeric cadence + markers when traits are present', async () => {
    getTraits.mockResolvedValue({
      communicationProfile: {
        formality: 4, verbosity: 7, avgSentenceLength: 18,
        distinctiveMarkers: ['em-dashes', 'first-principles framing'],
      },
    });
    const bio = await buildAvatarBio();
    expect(bio.hasVoiceTraits).toBe(true);
    expect(bio.sections.howISpeak).toContain('Cadence:');
    expect(bio.sections.howISpeak).toContain('4/10');
    expect(bio.sections.howISpeak).toContain('em-dashes');
  });

  it('blurb length omits refuse-topic and humor detail', async () => {
    const bio = await buildAvatarBio({ length: 'blurb' });
    expect(bio.length).toBe('blurb');
    expect(bio.sections.whoIAm).not.toContain('Will not engage with');
    expect(bio.sections.howISpeak).not.toContain('Humor:');
  });

  it('excludes documents the user has disabled in meta', async () => {
    // SOUL.md disabled → identity/tone/values-from-soul must not surface, and the
    // name falls back rather than leaking the disabled doc's content.
    loadMeta.mockResolvedValue({
      documents: [{ filename: 'SOUL.md', enabled: false }],
    });
    const bio = await buildAvatarBio();
    expect(bio.name).toBe('the user');
    expect(bio.sections.whoIAm).not.toContain('Ada Lumen');
    expect(bio.sections.howISpeak).not.toContain('Peer collaborator with sharp edges');
    // A still-enabled doc (COMMUNICATION.md) is unaffected.
    expect(bio.sections.howISpeak.toLowerCase()).toContain('direct');
  });

  it('falls back gracefully when documents are missing', async () => {
    const fsp = await import('node:fs/promises');
    fsp.readFile.mockRejectedValue(new Error('ENOENT'));
    getGoals.mockResolvedValue({ goals: [] });
    const bio = await buildAvatarBio();
    expect(bio.name).toBe('the user');
    expect(bio.sections.whoIAm).toContain('No identity data yet');
    expect(bio.sections.howISpeak).toContain('No communication data yet');
  });

  it('stays deterministic when arbitrary Markdown leaves a section unparsed', async () => {
    DOCS['TECHNICAL.md'] = '# Working Notes\nBuilds durable distributed systems.';
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';

    const bio = await buildAvatarBio();

    expect(bio.sections.whatIKnow).toContain('No knowledge data yet');
    expect(callProviderAI).not.toHaveBeenCalled();
  });
});

describe('polishAvatarBio', () => {
  it('rejects when the provider is missing or disabled', async () => {
    getProviderById.mockResolvedValue(null);
    const res = await polishAvatarBio({ providerId: 'x', model: 'm' });
    expect(res.error).toMatch(/provider not found/i);
    expect(callProviderAI).not.toHaveBeenCalled();
  });

  it('returns refined content on a well-formed provider response', async () => {
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({
      text: '## Who I Am\nI am Ada.\n## How I Speak\nDirectly.\n## What I Know\nSystems.',
    });
    const res = await polishAvatarBio({ providerId: 'x', model: 'm' });
    expect(res.error).toBeUndefined();
    expect(res.content).toContain('Who I Am');
    expect(res.tokenEstimate).toBeGreaterThan(0);
    expect(callProviderAI.mock.calls[0][2]).not.toContain('RAW SOURCE MARKDOWN FOR MISSING AVATAR BIO SECTIONS');
  });

  it('adds only relevant raw enabled documents when canonical parsing leaves a section empty', async () => {
    DOCS['TECHNICAL.md'] = '# Working Notes\nBuilds durable distributed systems.';
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({
      text: '## Who I Am\nI am Ada.\n## How I Speak\nDirectly.\n## What I Know\nSystems.',
    });

    await polishAvatarBio({ providerId: 'x', model: 'm' });

    const prompt = callProviderAI.mock.calls[0][2];
    expect(prompt).toContain('The canonical parser found no usable structured data for: What I Know.');
    expect(prompt).toContain('### TECHNICAL.md\n# Working Notes');
    expect(prompt).toContain('### CREATIVE.md\n# Creative Notes');
    expect(prompt).toContain('### COGNITIVE.md\n# Thinking Notes');
    expect(prompt).not.toContain('### VALUES.md');
  });

  it('stops filling the fallback budget once it cannot even fit a truncation marker, instead of appending empty stub headers', async () => {
    // A near-budget-exhausting first document leaves a small positive `remaining`
    // (20 chars) that is still > 0 but below trimContextToBudget's own truncation
    // marker length (44 chars) — regression coverage for the case where that
    // returns '' and the loop must treat the budget as exhausted rather than
    // looping through every remaining filename appending an empty '### file' block.
    DOCS['TECHNICAL.md'] = `# Working Notes\n${'x'.repeat(11963)}`; // trims to exactly 11,980 chars
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({
      text: '## Who I Am\nI am Ada.\n## How I Speak\nDirectly.\n## What I Know\nSystems.',
    });

    await polishAvatarBio({ providerId: 'x', model: 'm' });

    const prompt = callProviderAI.mock.calls[0][2];
    expect(prompt).toContain('### TECHNICAL.md');
    expect(prompt).not.toContain('### CREATIVE.md');
    expect(prompt).not.toContain('### COGNITIVE.md');
  });

  it('reports context.truncated with counts when sources exceed the budget', async () => {
    DOCS['TECHNICAL.md'] = `# Working Notes\n${'x'.repeat(11963)}`;
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({ text: '## Who I Am\nI am Ada.' });

    const res = await polishAvatarBio({ providerId: 'x', model: 'm' });

    expect(res.context).toEqual({ truncated: true, chars: expect.any(Number), limit: 12000 });
    expect(res.context.chars).toBeGreaterThan(0);
    expect(res.context.chars).toBeLessThanOrEqual(12000);
  });

  it('reports context.truncated false when sources fit the budget', async () => {
    DOCS['TECHNICAL.md'] = '# Working Notes\nBuilds durable distributed systems.';
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({ text: '## Who I Am\nI am Ada.' });

    const res = await polishAvatarBio({ providerId: 'x', model: 'm' });

    expect(res.context.truncated).toBe(false);
    expect(res.context.limit).toBe(12000);
  });

  it('never sends a disabled document through the raw Markdown fallback', async () => {
    DOCS['TECHNICAL.md'] = '# Private Notes\nDo not share this technical detail.';
    DOCS['CREATIVE.md'] = '# Creative Notes\nMakes interactive worlds.';
    DOCS['COGNITIVE.md'] = '# Thinking Notes\nReasons from evidence.';
    loadMeta.mockResolvedValue({ documents: [{ filename: 'TECHNICAL.md', enabled: false }] });
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({
      text: '## Who I Am\nI am Ada.\n## How I Speak\nDirectly.\n## What I Know\nSystems.',
    });

    await polishAvatarBio({ providerId: 'x', model: 'm' });

    const prompt = callProviderAI.mock.calls[0][2];
    expect(prompt).not.toContain('Do not share this technical detail.');
    expect(prompt).toContain('### CREATIVE.md\n# Creative Notes');
  });

  it('surfaces an unparseable response instead of passing it off as a bio', async () => {
    getProviderById.mockResolvedValue({ id: 'x', enabled: true });
    callProviderAI.mockResolvedValue({ text: 'Sorry, I cannot help with that.' });
    const res = await polishAvatarBio({ providerId: 'x', model: 'm' });
    expect(res.error).toMatch(/could not be parsed/i);
    expect(res.rawResponse).toBeTruthy();
  });
});
