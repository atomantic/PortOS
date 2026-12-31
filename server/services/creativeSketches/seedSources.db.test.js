/** What a sketch can start from, read from disposable PostgreSQL: live, styled and unfinished records only. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { toPgJson } from '../../lib/pgJson.js';

// The test runner points these two stores at files; read their PostgreSQL side.
vi.mock('../musicVideo/projects/projects.js', async () => ({ listProjectFields: (await import('../musicVideo/projects/projectsDB.js')).listProjectFields }));
vi.mock('../storyboards/index.js', async () => ({ listStoryboards: (await import('../storyboards/db.js')).listSummaries }));
vi.mock('../brain/brainStorage.js', () => ({ getIdeas: async () => [
  { id: 'idea-1', title: 'The room', oneLiner: 'Only the clocks disagree.', notes: 'Keep the camera still.', status: 'active' },
  { id: 'idea-2', title: 'Finished', oneLiner: 'Done.', status: 'done' },
] }));
vi.mock('../writersRoom/local.js', () => ({ listWorks: async () => [
  { id: 'work-1', title: 'Open film', kind: 'screenplay', status: 'drafting', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'work-2', title: 'Finished film', kind: 'screenplay', status: 'complete', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'work-3', title: 'A novel', kind: 'novel', status: 'drafting', updatedAt: '2026-01-01T00:00:00.000Z' },
] }));
vi.mock('../writersRoom/search/scriptText.js', () => ({ readScriptText: async () => 'INT. BOAT SHED - DAWN' }));
vi.mock('../taste-questionnaire.js', () => ({ getTasteProfile: async () => ({ sections: [
  { id: 'movies', label: 'Movies', description: 'What resonates', status: 'completed', summary: 'Likes long takes.' },
  { id: 'music', label: 'Music', description: 'What you play', status: 'completed', summary: null },
  { id: 'art', label: 'Art', description: 'What you hang up', status: 'in_progress', summary: null },
  { id: 'food', label: 'Food', description: 'What you cook', status: 'pending', summary: null },
] }) }));

const { readSeedCandidates } = await import('./seedSources.js');
const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('creativeSketches/seedSources', health.connected, 'disposable PostgreSQL unavailable');
const UPDATED = '2026-01-01T00:00:00.000Z';
const PREFIX = 'seed-source-';

describe.runIf(runDb)('readSeedCandidates', () => {
  const removeSeeds = async () => {
    for (const table of ['mood_boards', 'music_video_projects', 'catalog_ingredients']) await query(`DELETE FROM ${table} WHERE id LIKE $1`, [`${PREFIX}%`]);
  };
  beforeEach(async () => {
    await ensureSchema();
    await removeSeeds();
  });
  // Later files read the whole table, so nothing may stay behind.
  afterAll(async () => {
    await removeSeeds();
    await close();
  });

  it('reads styled boards, unused ideas, unfinished work and taste gaps, and leaves out what is deleted or done', async () => {
    const board = (id, data, deleted = false) => query('INSERT INTO mood_boards (id, name, data, deleted) VALUES ($1, $1, $2::jsonb, $3)', [PREFIX + id, toPgJson(data), deleted]);
    await board('styled', { style: { prompt: 'chalky film', negativePrompt: 'gloss' }, items: [] });
    await board('plain', { style: null, items: [] });
    await board('gone', { style: { prompt: 'deleted look' } }, true);
    const video = (id, status, data = {}) => query('INSERT INTO music_video_projects (id, status, data) VALUES ($1, $2, $3::jsonb)', [PREFIX + id, status, toPgJson({ name: PREFIX + id, updatedAt: UPDATED, ...data })]);
    await video('open', 'draft', { concept: { prompt: 'A diver sorts letters.', style: 'grain' } });
    await video('done', 'complete', { renderHistoryId: 'render-1' });
    await video('archived', 'draft', { libraryArchived: true });
    await video('reopened', 'complete', { renderHistoryId: 'render-1', completion: { state: 'in-progress', markedAt: UPDATED } });
    await query("INSERT INTO catalog_ingredients (id, type, name, payload) VALUES ($1, 'idea', 'Glass orchard', $2::jsonb)", [`${PREFIX}idea`, toPgJson({ summary: 'Trees that ring.' })]);

    await query("INSERT INTO catalog_ingredients (id, type, name, payload, tags) VALUES ($1, 'idea', 'AI sketch', $2::jsonb, $3)", [
      `${PREFIX}generated`, toPgJson({ summary: 'Generated output.' }), ['AI-generated', 'Creative-Commission'],
    ]);
    await query("INSERT INTO catalog_ingredients (id, type, name, payload) VALUES ($1, 'idea', 'Untagged generated sketch', $2::jsonb)", [
      `${PREFIX}provenance`, toPgJson({ summary: 'Generated output.', commissionSketch: { sketchId: 'a-sketch' } }),
    ]);

    const { boards, ideas, unfinished, memory } = await readSeedCandidates();
    const mine = list => list.filter(({ id }) => id.startsWith(PREFIX));
    expect(mine(boards)).toEqual([{ kind: 'mood-board', id: `${PREFIX}styled`, label: `${PREFIX}styled`, text: 'chalky film\nAvoid: gloss' }]);
    expect(ideas).toContainEqual({ kind: 'brain.idea', id: 'idea-1', label: 'The room', text: 'Only the clocks disagree.\nKeep the camera still.' });
    expect(ideas.some(({ id }) => id === 'idea-2')).toBe(false);
    expect(mine(ideas)).toEqual([{ kind: 'catalog.ingredient', id: `${PREFIX}idea`, label: 'Glass orchard', text: 'Trees that ring.' }]);
    expect(mine(unfinished).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { kind: 'music-video', id: `${PREFIX}open`, label: `${PREFIX}open`, updatedAt: UPDATED, text: 'A diver sorts letters.\ngrain' },
      { kind: 'music-video', id: `${PREFIX}reopened`, label: `${PREFIX}reopened`, updatedAt: UPDATED, text: '' },
    ]);
    expect(unfinished.filter(({ kind }) => kind === 'work')).toEqual([expect.objectContaining({ id: 'work-1', text: 'The script opens:\nINT. BOAT SHED - DAWN' })]);
    expect(memory).toEqual([{ kind: 'taste-section', id: 'food', label: 'Food', text: 'What you cook' }]);
  });
});
