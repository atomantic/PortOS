import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';

// File-backed store so real series/issues run in-memory (mirrors autopilot test).
const fileStore = new Map();
vi.mock('../../lib/fileUtils.js', () => ({
  tryReadFile: vi.fn().mockResolvedValue(null),
  PATHS: { data: '/mock/data', cos: '/mock/data/cos' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn(async (path, data) => { fileStore.set(path, data); }),
  readJSONFile: vi.fn(async (path, fallback) => (fileStore.has(path) ? fileStore.get(path) : fallback)),
}));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

// Control the canon returned for a series without standing up a real universe.
let canon = { characters: [], places: [], objects: [] };
vi.mock('./seriesCanon.js', () => ({ getSeriesCanon: vi.fn(async () => canon) }));

const seriesSvc = await import('./series.js');
const issuesSvc = await import('./issues.js');
const readiness = await import('./canonReadiness.js');
const { gradeCanonDescription, gradeReferencedNouns, checkIssueCanonReadiness, checkSeriesCanonReadiness } = readiness;

const charDescOf = (e) => e.physicalDescription || e.description || '';

beforeEach(() => {
  fileStore.clear();
  canon = { characters: [], places: [], objects: [] };
  vi.clearAllMocks();
});

describe('gradeCanonDescription (pure)', () => {
  it('grades none / thin / sufficient by description presence + length', () => {
    expect(gradeCanonDescription(charDescOf, { physicalDescription: '' })).toBe('none');
    expect(gradeCanonDescription(charDescOf, { physicalDescription: '   ' })).toBe('none');
    expect(gradeCanonDescription(charDescOf, { physicalDescription: 'tall, red hair' })).toBe('thin');
    expect(gradeCanonDescription(charDescOf, {
      physicalDescription: 'A tall woman with close-cropped silver hair, a scar over her left eye, and a long grey coat.',
    })).toBe('sufficient');
  });

  it('falls back from physicalDescription to description for characters', () => {
    expect(gradeCanonDescription(charDescOf, { description: 'A tall woman with a long grey weathered coat and boots.' })).toBe('sufficient');
  });
});

describe('gradeReferencedNouns (pure)', () => {
  const canonFixture = {
    characters: [
      { id: 'c1', name: 'Maggie', physicalDescription: 'A wiry hacker in a hoodie with restless hands and tired eyes.' },
      { id: 'c2', name: 'Kai', physicalDescription: '' }, // off-page, never described
    ],
    places: [{ id: 'p1', name: 'The Vault', description: '' }],
    objects: [{ id: 'o1', name: 'the backdoor', description: '' }],
  };

  it('flags referenced-but-undescribed nouns as `none` and ready=false', () => {
    const text = 'Maggie opens the backdoor inside The Vault.';
    const out = gradeReferencedNouns(text, canonFixture);
    expect(out.ready).toBe(false);
    const noneIds = out.none.map((n) => n.id).sort();
    expect(noneIds).toEqual(['o1', 'p1']); // The Vault + the backdoor
    expect(out.none.find((n) => n.id === 'p1')).toMatchObject({ name: 'The Vault', kind: 'place' });
  });

  it('does NOT flag a noun that is never referenced in the text (off-page Kai)', () => {
    // Kai is undescribed but absent from THIS panel text → not a blocker here.
    const text = 'Maggie types at her terminal.';
    const out = gradeReferencedNouns(text, {
      characters: [canonFixture.characters[0], canonFixture.characters[1]],
      places: [], objects: [],
    });
    expect(out.none).toHaveLength(0);
    expect(out.ready).toBe(true);
  });

  it('is ready when every referenced noun is described', () => {
    const text = 'Maggie types.';
    const out = gradeReferencedNouns(text, { characters: [canonFixture.characters[0]], places: [], objects: [] });
    expect(out.ready).toBe(true);
    expect(out.referenced).toBe(1);
  });

  it('returns ready for empty text', () => {
    expect(gradeReferencedNouns('', canonFixture).ready).toBe(true);
  });
});

describe('checkIssueCanonReadiness (matches the visual source)', () => {
  async function seedIssue({ comicScript, prose }) {
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const issue = await issuesSvc.createIssue({ seriesId: series.id, title: 'I1', number: 1 });
    if (comicScript) await issuesSvc.updateStage(issue.id, 'comicScript', { status: 'ready', output: comicScript });
    if (prose) await issuesSvc.updateStage(issue.id, 'prose', { status: 'ready', output: prose });
    return issue.id;
  }

  it('flags a character drawn in a panel but undescribed', async () => {
    canon = { characters: [{ id: 'c1', name: 'Aria', physicalDescription: '' }], places: [], objects: [] };
    const issueId = await seedIssue({ comicScript: 'PAGE 1\nPANEL 1\nAria stands in the doorway.' });
    const report = await checkIssueCanonReadiness(issueId);
    expect(report.ready).toBe(false);
    expect(report.none.map((n) => n.name)).toContain('Aria');
  });

  it('does not declare an outline-only comic issue visually ready', async () => {
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const issue = await issuesSvc.createIssue({ seriesId: series.id, title: 'Outline', number: 1 });
    await issuesSvc.updateStage(issue.id, 'idea', { status: 'edited', input: 'Aria finds the door.' });

    const report = await checkIssueCanonReadiness(issue.id);
    expect(report).toMatchObject({
      ready: false,
      referenced: 0,
      blockingReason: 'missing-visual-source',
      missingSourceStages: ['comicScript'],
    });
  });

  it('requires both visual scripts for a hybrid series', async () => {
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic+tv' });
    const issue = await issuesSvc.createIssue({ seriesId: series.id, title: 'Hybrid', number: 1 });
    await issuesSvc.updateStage(issue.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nAn empty room.' });

    const report = await checkIssueCanonReadiness(issue.id);
    expect(report.ready).toBe(false);
    expect(report.missingSourceStages).toEqual(['teleplay']);

    const comicOnly = await checkIssueCanonReadiness(issue.id, { sourceStages: ['comicScript'] });
    expect(comicOnly.ready).toBe(true);
    expect(comicOnly.sourceStages).toEqual(['comicScript']);
    expect(comicOnly.missingSourceStages).toEqual([]);
  });

  it('does not flag a character named only in dialogue body (not drawn)', async () => {
    canon = { characters: [
      { id: 'c1', name: 'Maggie', physicalDescription: '' },
      { id: 'c2', name: 'Kai', physicalDescription: '' },
    ], places: [], objects: [] };
    const issueId = await seedIssue({ comicScript: 'PAGE 1\nPANEL 1\nMaggie sits alone at her terminal.\nMAGGIE: Kai called about the backdoor.' });
    const report = await checkIssueCanonReadiness(issueId);
    const names = report.none.map((n) => n.name);
    expect(names).toContain('Maggie'); // drawn (in action + speaks) and undescribed
    expect(names).not.toContain('Kai'); // only named inside dialogue body → not drawn
  });

  it('flags a character who speaks a line (drawn) when undescribed', async () => {
    canon = { characters: [{ id: 'c1', name: 'Kai', physicalDescription: '' }], places: [], objects: [] };
    const issueId = await seedIssue({ comicScript: 'PAGE 1\nPANEL 1\nTwo figures in shadow.\nKAI: I built it.' });
    const report = await checkIssueCanonReadiness(issueId);
    expect(report.none.map((n) => n.name)).toContain('Kai');
  });

  it('matches a speaker even with a dialogue modifier (KAI (WHISPERED): …)', async () => {
    canon = { characters: [{ id: 'c1', name: 'Kai', physicalDescription: '' }], places: [], objects: [] };
    const issueId = await seedIssue({ comicScript: 'PAGE 1\nPANEL 1\nTwo figures in shadow.\nKAI (WHISPERED): I built it.' });
    const report = await checkIssueCanonReadiness(issueId);
    expect(report.none.map((n) => n.name)).toContain('Kai');
  });

  it('does NOT count an off-panel speaker (KAI (OFF-PANEL): …) as drawn', async () => {
    canon = { characters: [{ id: 'c1', name: 'Kai', physicalDescription: '' }], places: [], objects: [] };
    const issueId = await seedIssue({ comicScript: 'PAGE 1\nPANEL 1\nMaggie stares at the screen.\nKAI (OFF-PANEL): I built it.' });
    const report = await checkIssueCanonReadiness(issueId);
    expect(report.none.map((n) => n.name)).not.toContain('Kai'); // heard, not drawn
  });

  it('does NOT flag an off-page character (in prose only, not in panels)', async () => {
    // Aria appears only in prose narration, never in the comic-script panels.
    canon = { characters: [{ id: 'c1', name: 'Aria', physicalDescription: '' }], places: [], objects: [] };
    const issueId = await seedIssue({
      comicScript: 'PAGE 1\nPANEL 1\nA dark server room, no one in frame.',
      prose: 'Maggie thought about Aria, who had built the backdoor years ago.',
    });
    const report = await checkIssueCanonReadiness(issueId);
    expect(report.ready).toBe(true); // Aria never drawn → not a visual blocker
  });
});

describe('checkSeriesCanonReadiness (roll-up)', () => {
  it('checks only the specified pilot without weakening the series-wide report', async () => {
    canon = { characters: [], places: [], objects: [] };
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const pilot = await issuesSvc.createIssue({ seriesId: series.id, title: 'I1', number: 1 });
    await issuesSvc.updateStage(pilot.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nRain falls.' });
    const later = await issuesSvc.createIssue({ seriesId: series.id, title: 'I2', number: 2 });
    const report = await checkSeriesCanonReadiness(series.id, { issueId: pilot.id });
    expect(report.ready).toBe(true);
    expect(report.issues.map((issue) => issue.issueId)).toEqual([pilot.id]);
    expect((await checkSeriesCanonReadiness(series.id)).blockingIssues).toMatchObject([
      { issueId: later.id, missingSourceStages: ['comicScript'] },
    ]);
    await expect(checkSeriesCanonReadiness(series.id, { issueId: 'missing' })).rejects.toThrow(/no longer belongs/);
  });

  it('aggregates undescribed drawn nouns across issues', async () => {
    canon = { characters: [{ id: 'c1', name: 'Aria', physicalDescription: '' }], places: [], objects: [] };
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const i1 = await issuesSvc.createIssue({ seriesId: series.id, title: 'I1', number: 1 });
    await issuesSvc.updateStage(i1.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nAria enters.' });
    const report = await checkSeriesCanonReadiness(series.id);
    expect(report.ready).toBe(false);
    expect(report.undescribed.map((n) => n.name)).toContain('Aria');
    expect(report.blockingIssues).toHaveLength(1);
  });

  it('uses one lean loadAllForSeries read with zero per-issue loadOne reads for series-wide checks', async () => {
    canon = { characters: [{ id: 'c1', name: 'Aria', physicalDescription: '' }], places: [], objects: [] };
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const i1 = await issuesSvc.createIssue({ seriesId: series.id, title: 'I1', number: 1 });
    const i2 = await issuesSvc.createIssue({ seriesId: series.id, title: 'I2', number: 2 });
    const i3 = await issuesSvc.createIssue({ seriesId: series.id, title: 'I3', number: 3 });
    await issuesSvc.updateStage(i1.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nRain falls.' });
    await issuesSvc.updateStage(i2.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nAria enters.' });
    await issuesSvc.updateStage(i3.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nNight falls.' });

    const store = issuesSvc.issueStore();
    const loadAllSpy = vi.spyOn(store, 'loadAllForSeries');
    const loadOneSpy = vi.spyOn(store, 'loadOne');
    try {
      const report = await checkSeriesCanonReadiness(series.id, { series });
      expect(report.issues.map((item) => item.issueId)).toEqual([i1.id, i2.id, i3.id]);
      expect(report.issues.map((item) => item.number)).toEqual([1, 2, 3]);
      expect(report.ready).toBe(false);
      expect(loadAllSpy).toHaveBeenCalledTimes(1);
      expect(loadAllSpy).toHaveBeenCalledWith(series.id, { withHistory: false });
      expect(loadOneSpy).not.toHaveBeenCalled();
    } finally {
      loadAllSpy.mockRestore();
      loadOneSpy.mockRestore();
    }
  });

  it('uses one loadOne read and zero loadAllForSeries reads when issueId is specified, rejecting absent, deleted, or moved issues', async () => {
    canon = { characters: [], places: [], objects: [] };
    const series = await seriesSvc.createSeries({ name: 'S1', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const otherSeries = await seriesSvc.createSeries({ name: 'S2', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const pilot = await issuesSvc.createIssue({ seriesId: series.id, title: 'Pilot', number: 1 });
    await issuesSvc.updateStage(pilot.id, 'comicScript', { status: 'ready', output: 'PAGE 1\nPANEL 1\nRain falls.' });
    const deleted = await issuesSvc.createIssue({ seriesId: series.id, title: 'Deleted', number: 2 });
    await issuesSvc.deleteIssue(deleted.id);
    const foreign = await issuesSvc.createIssue({ seriesId: otherSeries.id, title: 'Foreign', number: 1 });

    const store = issuesSvc.issueStore();
    const loadAllSpy = vi.spyOn(store, 'loadAllForSeries');
    const loadOneSpy = vi.spyOn(store, 'loadOne');
    try {
      const report = await checkSeriesCanonReadiness(series.id, { issueId: pilot.id, series });
      expect(report.ready).toBe(true);
      expect(report.issues.map((item) => item.issueId)).toEqual([pilot.id]);
      expect(loadAllSpy).not.toHaveBeenCalled();
      expect(loadOneSpy).toHaveBeenCalledTimes(1);
      expect(loadOneSpy).toHaveBeenCalledWith(pilot.id);

      await expect(checkSeriesCanonReadiness(series.id, { issueId: 'missing' }))
        .rejects.toThrow('Visual production issue no longer belongs to this series');
      await expect(checkSeriesCanonReadiness(series.id, { issueId: deleted.id }))
        .rejects.toThrow('Visual production issue no longer belongs to this series');
      await expect(checkSeriesCanonReadiness(series.id, { issueId: foreign.id }))
        .rejects.toThrow('Visual production issue no longer belongs to this series');
      expect(loadAllSpy).not.toHaveBeenCalled();
    } finally {
      loadAllSpy.mockRestore();
      loadOneSpy.mockRestore();
    }
  });

  it('skips getIssue when checkIssueCanonReadiness receives a preloaded issue', async () => {
    canon = { characters: [{ id: 'c1', name: 'Aria', physicalDescription: '' }], places: [], objects: [] };
    const series = await seriesSvc.createSeries({ name: 'S', logline: 'L', premise: 'P', targetFormat: 'comic' });
    const created = await issuesSvc.createIssue({ seriesId: series.id, title: 'I1', number: 1 });
    await issuesSvc.updateStage(created.id, 'comicScript', {
      status: 'ready',
      output: 'PAGE 1\nPANEL 1\nAria stands in the doorway.',
    });
    const loaded = await issuesSvc.getIssue(created.id);

    const loadOneSpy = vi.spyOn(issuesSvc.issueStore(), 'loadOne');
    try {
      const report = await checkIssueCanonReadiness(loaded.id, { issue: loaded, series, canon });
      expect(report.ready).toBe(false);
      expect(report.none.map((n) => n.name)).toContain('Aria');
      expect(loadOneSpy).not.toHaveBeenCalled();
    } finally {
      loadOneSpy.mockRestore();
    }
  });
});

describe('canonDescriptionInputs (fingerprint projection, #4111)', () => {
  const { canonDescriptionInputs } = readiness;

  it('projects the same description text the grading reads, per kind', () => {
    const out = canonDescriptionInputs({
      characters: [{ id: 'c1', name: 'Aria', description: 'a tall figure' }],
      places: [{ id: 'p1', name: 'The Bay', description: 'grey water', palette: 'slate' }],
      objects: [{ id: 'o1', name: 'The Key', significance: 'opens the vault' }],
    });
    expect(out.character[0]).toMatchObject({ id: 'c1', name: 'Aria', description: 'a tall figure', locked: false });
    expect(out.place[0].description).toBe('grey water. slate');
    expect(out.object[0].description).toBe('opens the vault');
  });

  it('changes when a description is edited', () => {
    const before = canonDescriptionInputs({ characters: [{ id: 'c1', name: 'Aria', description: 'a tall figure' }] });
    const after = canonDescriptionInputs({ characters: [{ id: 'c1', name: 'Aria', description: 'a short figure' }] });
    expect(after).not.toEqual(before);
  });

  it('is stable across a canon re-order (a re-order is not an edit)', () => {
    const a = { id: 'c1', name: 'Aria', description: 'x' };
    const b = { id: 'c2', name: 'Bex', description: 'y' };
    expect(canonDescriptionInputs({ characters: [a, b] })).toEqual(canonDescriptionInputs({ characters: [b, a] }));
  });

  it('tolerates a missing/empty canon', () => {
    expect(canonDescriptionInputs(null)).toEqual({ character: [], place: [], object: [] });
  });
});
