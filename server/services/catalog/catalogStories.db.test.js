import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { toPgJson } from '../../lib/pgJson.js';

const { checkHealth, ensureSchema, close, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const { listIngredients } = await import('../catalogDB/ingredients.js');
const { listCatalogStories, joinStory, draftStoryMember, __setStoryDepsForTests } = await import('./catalogStories.js');
const catalogDB = await import('./catalogDB.js');
const { CANONICAL_REFS_CTE, storyboardPanelMembersSql } = await import('../catalogDB/shared.js');
const { listVideoSubjectLinks, linkVideoSubjects, addCatalogRecordToVideo, saveVideoSubjectToCatalog } = await import('../musicVideo/catalogCast.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('services/catalog/catalogStories.db.test', health.connected, health.error);
if (ready) await ensureSchema();

const key = `story-${randomUUID().slice(0, 8)}`;
const ids = {
  universe: `${key}-universe`,
  lead: `cat-chr-${key}-lead`,
  friend: `cat-chr-${key}-friend`,
  rink: `cat-plc-${key}-rink`,
  board: `sb-${key}`,
  video: `mv-${key}`,
  series: `${key}-series`,
  screenplay: `wr-sp-${key}`,
  essay: `wr-es-${key}`,
};
const board = {
  id: ids.board, name: 'Example Story', universeId: null, logline: 'Two skaters chase one last night.',
  beats: [{ id: 'beat-1', panels: [{ id: 'panel-1', castIds: [ids.lead], environmentIds: [ids.rink], objectIds: [] }] }],
};

beforeAll(async () => {
  if (!ready) return;
  await query('INSERT INTO universes (id, name, data) VALUES ($1, $2, $3::jsonb)', [ids.universe, 'Example world', toPgJson({ logline: 'A city that never sleeps.' })]);
  await query(`INSERT INTO catalog_ingredients (id, type, name, payload) VALUES
    ($1, 'character', 'Example Lead', '{"physicalDescription":"Tall, red jacket.","forms":[{"id":"teen","label":"Teen","age":"17","description":"Seventeen, braids."},{"id":"kid","label":"Kid","age":"7"}]}'::jsonb),
    ($2, 'character', 'Example Friend', '{}'::jsonb), ($3, 'place', 'Example Rink', '{}'::jsonb)`, [ids.lead, ids.friend, ids.rink]);
  await query(`INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES
    ($1, 'universe', $3, 'owner'), ($2, 'universe', $3, 'owner')`, [ids.lead, ids.friend, ids.universe]);
  await query('INSERT INTO storyboards (id, name, universe_id, data) VALUES ($1, $2, NULL, $3::jsonb)', [ids.board, board.name, toPgJson(board)]);
  await query('INSERT INTO music_video_projects (id, data) VALUES ($1, $2::jsonb)', [ids.video, toPgJson({ name: 'Example Video', concept: { universeId: ids.universe } })]);
  await query('INSERT INTO pipeline_series (id, name, universe_id) VALUES ($1, $2, $3)', [ids.series, 'Example Series', ids.universe]);
  // A Film screenplay has no universe of its own; a non-screenplay work is never a story.
  await query(`INSERT INTO writers_room_works (id, title, kind) VALUES ($1, 'Example Screenplay', 'screenplay'), ($2, 'Example Essay', 'essay')`, [ids.screenplay, ids.essay]);
  await query(`INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES ($1, 'work', $2, 'cast')`, [ids.lead, ids.screenplay]);
});

afterAll(async () => {
  if (!ready) return;
  await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = ANY($1)', [[ids.lead, ids.friend, ids.rink]]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [[ids.lead, ids.friend, ids.rink]]);
  for (const [table, id] of [['storyboards', ids.board], ['music_video_projects', ids.video], ['pipeline_series', ids.series], ['writers_room_works', ids.screenplay], ['writers_room_works', ids.essay], ['universes', ids.universe]])
    await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  await close();
});

const ours = async (type) => (await listCatalogStories({ type })).filter((story) => story.id.includes(key));

describe.skipIf(!ready)('catalog stories', () => {
  it('lists storyboards, videos and series with per-type members, placing a universe-less board by its cast', async () => {
    const stories = await ours('character');
    expect(stories.map((s) => [s.kind, s.name, s.count, s.universeIds, s.joinable]).sort()).toEqual([
      ['music-video', 'Example Video', 0, [ids.universe], true],
      ['series', 'Example Series', 0, [ids.universe], true],
      ['work', 'Example Screenplay', 1, [ids.universe], true],
      ['storyboard', 'Example Story', 1, [ids.universe], true],
    ].sort());
    const places = await ours('place');
    expect(places.find((s) => s.kind === 'storyboard').count).toBe(1);
  });

  it('joins a record to a storyboard and lists panel cast plus joined cast under the story filter', async () => {
    await expect(joinStory('storyboard', ids.board, ids.friend)).resolves.toMatchObject({ role: 'cast' });
    const { items } = await listIngredients({ type: 'character', refKind: 'storyboard', refId: ids.board });
    expect(items.map((item) => item.name).sort()).toEqual(['Example Friend', 'Example Lead']);
    expect((await ours('character')).find((s) => s.kind === 'storyboard').count).toBe(2);
  });

  it('joins a record to a Film screenplay', async () => {
    await expect(joinStory('work', ids.screenplay, ids.friend)).resolves.toMatchObject({ refKind: 'work', refId: ids.screenplay });
    expect((await ours('character')).find((s) => s.kind === 'work').count).toBe(2);
    await expect(joinStory('work', ids.essay, ids.friend)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a missing story', async () => {
    await expect(joinStory('storyboard', `${ids.board}-gone`, ids.friend)).rejects.toMatchObject({ status: 404 });
  });

  // A video's subjects live in its project record; the catalog side is real.
  const videoDeps = (subjects) => {
    let project = { id: ids.video, name: 'Example Video', concept: { universeId: ids.universe, subjects } };
    return {
      catalogDB,
      get project() { return project; },
      getProject: async () => project,
      mutateProjectRecord: async (_id, transform) => { project = (await transform(project)).project; return { project }; },
      queueProjectCatalogLinkSync: vi.fn(async () => null),
    };
  };

  it('suggests the same-named record and the age form a subject names, then links it', async () => {
    const d = videoDeps([
      { id: 'mvc-a', kind: 'character', name: 'Example Lead (17)' },
      { id: 'mvc-b', kind: 'character', name: 'Example Lead' },
      { id: 'mvc-c', kind: 'character', name: 'Nobody Known' },
      { id: 'mvc-d', kind: 'place', name: 'Example Rink' },
    ]);
    const { subjects } = await listVideoSubjectLinks(ids.video, { type: 'character' }, d);
    expect(subjects.map((s) => [s.id, s.suggestion?.ingredientId ?? null, s.suggestion?.formId ?? null])).toEqual([
      ['mvc-a', ids.lead, 'teen'], ['mvc-b', ids.lead, null], ['mvc-c', null, null],
    ]);
    const res = await linkVideoSubjects(ids.video, [{ subjectId: 'mvc-a', ingredientId: ids.lead, formId: 'teen' }, { subjectId: 'mvc-b', ingredientId: ids.lead }], d);
    expect(res).toMatchObject({ linked: 2, unlinked: 0 });
    expect(d.project.concept.subjects[0]).toMatchObject({ name: 'Example Lead (17)', ingredientId: ids.lead, castForm: { id: 'teen', label: 'Teen', age: 17 } });
    expect(d.project.concept.subjects[1].castForm).toBeUndefined();
    expect(d.queueProjectCatalogLinkSync).toHaveBeenCalledWith(ids.video);
    const after = await listVideoSubjectLinks(ids.video, {}, d);
    expect(after.subjects[0].linked).toMatchObject({ id: ids.lead, forms: [{ id: 'teen', label: 'Teen' }, { id: 'kid', label: 'Kid' }] });

    await linkVideoSubjects(ids.video, [{ subjectId: 'mvc-a', ingredientId: null }], d);
    expect(d.project.concept.subjects[0]).not.toHaveProperty('ingredientId');
    expect(d.project.concept.subjects[0]).not.toHaveProperty('castForm');
  });

  it('ranks duplicate exact-name suggestions newest-first at equal rank and within the video universe', async () => {
    const olderUnowned = `cat-chr-${key}-dup-old`;
    const newerUnowned = `cat-chr-${key}-dup-new`;
    const olderOwned = `cat-chr-${key}-own-old`;
    const newerOwned = `cat-chr-${key}-own-new`;
    const dupName = `Example Dup ${key}`;
    const ownName = `Example Own ${key}`;
    await query(
      `INSERT INTO catalog_ingredients (id, type, name, payload, created_at) VALUES
        ($1, 'character', $5, '{}'::jsonb, NOW() - interval '2 hours'),
        ($2, 'character', $5, '{}'::jsonb, NOW() - interval '1 hour'),
        ($3, 'character', $6, '{}'::jsonb, NOW() - interval '2 hours'),
        ($4, 'character', $6, '{}'::jsonb, NOW() - interval '1 hour')`,
      [olderUnowned, newerUnowned, olderOwned, newerOwned, dupName, ownName],
    );
    await query(
      `INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES
        ($1, 'universe', $3, 'owner'), ($2, 'universe', $3, 'owner')`,
      [olderOwned, newerOwned, ids.universe],
    );
    try {
      const d = videoDeps([
        { id: 'mvc-dup', kind: 'character', name: dupName },
        { id: 'mvc-own', kind: 'character', name: ownName },
      ]);
      const { subjects } = await listVideoSubjectLinks(ids.video, { type: 'character' }, d);
      expect(subjects.find((s) => s.id === 'mvc-dup').suggestion?.ingredientId).toBe(newerUnowned);
      expect(subjects.find((s) => s.id === 'mvc-own').suggestion?.ingredientId).toBe(newerOwned);
    } finally {
      await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = ANY($1)', [[olderUnowned, newerUnowned, olderOwned, newerOwned]]);
      await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [[olderUnowned, newerUnowned, olderOwned, newerOwned]]);
    }
  });

  // Uniquely catches a linked subject keeping its stale description with no way to take the catalog's.
  it('shows the linked age\'s catalog description and can take it, refusing one that would not fit', async () => {
    const d = videoDeps([
      { id: 'mvc-a', kind: 'character', name: 'Example Lead (17)', description: 'Short hair.', ingredientId: ids.lead, castForm: { id: 'teen', label: 'Teen', age: 17 } },
      { id: 'mvc-b', kind: 'place', name: 'Example Rink', description: 'Old.', ingredientId: ids.rink },
    ]);
    const { subjects } = await listVideoSubjectLinks(ids.video, {}, d);
    expect(subjects[0].linked.appearance).toEqual({ field: 'form', formId: 'teen', text: 'Seventeen, braids.' });
    expect(subjects[1].linked.appearance).toEqual({ field: 'record', text: '' });
    await linkVideoSubjects(ids.video, [{ subjectId: 'mvc-a', ingredientId: ids.lead, formId: 'teen', useCatalogText: true }], d);
    expect(d.project.concept.subjects[0]).toMatchObject({ description: 'Seventeen, braids.', castForm: { id: 'teen' } });

    await query(`UPDATE catalog_ingredients SET payload = payload || jsonb_build_object('description', repeat('x', 1001)) WHERE id = $1`, [ids.rink]);
    await expect(linkVideoSubjects(ids.video, [{ subjectId: 'mvc-b', ingredientId: ids.rink, useCatalogText: true }], d))
      .rejects.toMatchObject({ status: 400, code: 'DESCRIPTION_TOO_LONG' });
    expect(d.project.concept.subjects[1].description).toBe('Old.');
    await query(`UPDATE catalog_ingredients SET payload = payload - 'description' WHERE id = $1`, [ids.rink]);
  });

  it('refuses a record of another kind or an age it does not have', async () => {
    const d = videoDeps([{ id: 'mvc-a', kind: 'character', name: 'Example Lead' }]);
    await expect(linkVideoSubjects(ids.video, [{ subjectId: 'mvc-a', ingredientId: ids.rink }], d)).rejects.toMatchObject({ status: 400, code: 'SUBJECT_KIND_MISMATCH' });
    await expect(linkVideoSubjects(ids.video, [{ subjectId: 'mvc-a', ingredientId: ids.lead, formId: 'elder' }], d)).rejects.toMatchObject({ status: 400, code: 'FORM_NOT_FOUND' });
  });

  // Uniquely catches the real catalog duplicating a saved subject, losing its reference, or reviving a deleted record.
  it('saves a subject to its own record once and never brings back a deleted one', async () => {
    const d = videoDeps([{ id: 'mvc-save', kind: 'place', name: 'Example Pier', description: 'Salt-worn planks.' }]);
    d.getUniverse = async () => null;
    d.project.visualSpec = { references: [{ id: 'r1', imageId: 'example-pier.png', role: 'set', label: 'Example Pier' }] };
    const subject = () => d.project.concept.subjects[0];

    await expect(saveVideoSubjectToCatalog(ids.video, 'mvc-save', d)).resolves.toMatchObject({ created: 1, kept: 0 });
    const id = subject().ingredientId;
    expect(id).toMatch(/^cat-plc-mv-/);
    try {
      expect(await catalogDB.getIngredient(id)).toMatchObject({ type: 'place', name: 'Example Pier', payload: { description: 'Salt-worn planks.' } });
      const references = async () => (await catalogDB.listMediaForIngredient(id)).filter((row) => row.kind === 'reference').map((row) => row.mediaKey);
      expect(await references()).toEqual(['example-pier.png']);

      await linkVideoSubjects(ids.video, [{ subjectId: 'mvc-save', ingredientId: null }], d);
      await saveVideoSubjectToCatalog(ids.video, 'mvc-save', d);
      expect(subject().ingredientId).toBe(id);
      expect((await query('SELECT id FROM catalog_ingredients WHERE id = $1', [id])).rows).toHaveLength(1);
      expect(await references()).toEqual(['example-pier.png']);

      await linkVideoSubjects(ids.video, [{ subjectId: 'mvc-save', ingredientId: null }], d);
      await catalogDB.deleteIngredient(id);
      await expect(saveVideoSubjectToCatalog(ids.video, 'mvc-save', d)).resolves.toMatchObject({ created: 0, kept: 1 });
      expect(subject().ingredientId).toBeUndefined();
      expect(await catalogDB.getIngredient(id)).toBeNull();
    } finally {
      await query('DELETE FROM catalog_ingredients WHERE id = $1', [id]);
    }
  });

  it('casts a record from the catalog side: links the subject named for it, else adds one', async () => {
    const d = videoDeps([{ id: 'mvc-a', kind: 'character', name: 'Example Lead (adult)' }]);
    await expect(addCatalogRecordToVideo(ids.video, ids.lead, d)).resolves.toMatchObject({ added: false, linked: 1 });
    expect(d.project.concept.subjects).toHaveLength(1);
    await expect(addCatalogRecordToVideo(ids.video, ids.lead, d)).resolves.toMatchObject({ added: false, linked: 0 });
    await expect(addCatalogRecordToVideo(ids.video, ids.friend, d)).resolves.toMatchObject({ added: true });
    expect(d.project.concept.subjects[1]).toMatchObject({ kind: 'character', name: 'Example Friend', role: 'supporting', ingredientId: ids.friend });
  });

  it('drafts with the universe, story and its cast as visible additions and the request as written', async () => {
    const runPrompt = vi.fn(async () => ({ text: '```json\n{"name":"Example Newcomer","description":"Short, green cap."}\n```' }));
    __setStoryDepsForTests({ resolveProvider: async () => ({ provider: { id: 'example-api', enabled: true }, selectedModel: 'example-model' }), runPrompt });
    const res = await draftStoryMember({ type: 'character', universeId: ids.universe, storyKind: 'storyboard', storyId: ids.board, prompt: 'A rival skater.' });
    expect(res.draft).toEqual({ name: 'Example Newcomer', content: 'Short, green cap.' });
    expect(res.promptAdditions.map((a) => a.id)).toEqual(expect.arrayContaining(['story-draft-instructions', 'universe', 'story', 'story-members']));
    expect(res.promptAdditions.find((a) => a.id === 'story-members').text).toContain('Example Lead (character): Tall, red jacket.');
    expect(res.sentPrompt).toContain('Request:\nA rival skater.');
    expect(runPrompt.mock.calls[0][0]).toMatchObject({ prompt: res.sentPrompt, source: 'catalog-story-draft' });
  });

  it('leaves deleted stories, members and universes out of the filter', async () => {
    const tables = [['storyboards', ids.board], ['music_video_projects', ids.video], ['pipeline_series', ids.series], ['writers_room_works', ids.screenplay]];
    const setDeleted = (value) => Promise.all(tables.map(([table, id]) => query(`UPDATE ${table} SET deleted = $2 WHERE id = $1`, [id, value])));
    await query('UPDATE universes SET deleted = true WHERE id = $1', [ids.universe]);
    await query('UPDATE catalog_ingredients SET deleted = true WHERE id = $1', [ids.friend]);
    const before = await ours('character');
    expect(before.find((s) => s.kind === 'work')).toMatchObject({ count: 1, universeIds: [] });
    await expect(draftStoryMember({ type: 'character', prompt: 'x', universeId: ids.universe })).rejects.toMatchObject({ status: 404 });
    await setDeleted(true);
    expect(await ours('character')).toEqual([]);
    await setDeleted(false);
    await query('UPDATE universes SET deleted = false WHERE id = $1', [ids.universe]);
    await query('UPDATE catalog_ingredients SET deleted = false WHERE id = $1', [ids.friend]);
  });

  it('sends the picked effort, and refuses a vanished context or an unreadable answer instead of drafting', async () => {
    const runPrompt = vi.fn(async () => ({ text: 'no record here' }));
    __setStoryDepsForTests({ resolveProvider: async () => ({ provider: { id: 'example-api', enabled: true }, selectedModel: 'example-model' }), runPrompt });
    const draft = (context) => draftStoryMember({ type: 'character', prompt: 'x', ...context });
    await expect(draft({ universeId: `${ids.universe}-gone` })).rejects.toMatchObject({ status: 404 });
    await expect(draft({ storyKind: 'storyboard', storyId: `${ids.board}-gone` })).rejects.toMatchObject({ status: 404 });
    expect(runPrompt).not.toHaveBeenCalled();
    await expect(draft({ effort: 'high' })).rejects.toMatchObject({ status: 422, code: 'STORY_DRAFT_UNREADABLE' });
    expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high' }));
  });

  // Uniquely catches the set-based id mapping in the story fragments drifting from
  // catalog_canonical_ingredient_id, which it replaced.
  it('follows shared identities, merges and undone merges the same way the per-row lookup does', async () => {
    const names = ['shared', 'shared-to', 'merged', 'merged-to', 'undone', 'undone-to', 'chain', 'chain-mid', 'chain-to'];
    const id = Object.fromEntries(names.map((name) => [name, `cat-chr-${key}-id-${name}`]));
    const all = Object.values(id);
    const boardId = `sb-${key}-identity`;
    const sources = ['shared', 'merged', 'undone', 'chain'].map((name) => id[name]);
    const sharedRef = { ingredient_id: id.shared, ref_kind: 'series', ref_id: ids.series, role: 'cast', deleted: false };
    try {
      await query(`INSERT INTO catalog_ingredients (id, type, name) SELECT t.id, 'character', t.id FROM unnest($1::text[]) AS t(id)`, [all]);
      // Two members share a universe and one is in two, so the story lists each once.
      await query('INSERT INTO universes (id, name) VALUES ($1, $1)', [`${ids.universe}-b`]);
      await query(`INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES
        ($1, 'universe', $3, 'cast'), ($2, 'universe', $4, 'cast'), ($1, 'universe', $5, 'cast'), ($6, 'universe', $3, 'cast')`,
      [id['merged-to'], id.undone, ids.universe, `${key}-gone-universe`, `${ids.universe}-b`, id['chain-to']]);
      await query('INSERT INTO storyboards (id, name, universe_id, data) VALUES ($1, $1, NULL, $2::jsonb)',
        [boardId, toPgJson({ beats: [{ panels: [{ castIds: sources }] }] })]);
      for (const [source, survivor, plan] of [['shared', 'shared-to', { source: { refs: [sharedRef] } }], ['chain', 'chain-mid', {}]]) {
        await query(`INSERT INTO catalog_identity_operations
          (id, source_id, survivor_id, source_owner, survivor_owner, local_owner, state, plan, plan_hash)
          VALUES ($1, $2, $3, 'fixture-peer', 'fixture-local', 'fixture-local', 'committed', $4::jsonb, 'fixture')`,
        [`${key}-op-${source}`, id[source], id[survivor], toPgJson(plan)]);
      }
      for (const [source, survivor, restored] of [['merged', 'merged-to', false], ['undone', 'undone-to', true], ['chain-mid', 'chain-to', false]]) {
        await query(`INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint, restored_at)
          VALUES ($1, $2, $3, '{}'::jsonb, 'fixture', CASE WHEN $4 THEN NOW() END)`, [`${key}-merge-${source}`, id[source], id[survivor], restored]);
      }

      const rows = async (sql) => (await query(sql)).rows.map((row) => Object.values(row).join('|')).sort();
      expect(await rows(`WITH ${CANONICAL_REFS_CTE} SELECT cid, ref_kind, ref_id FROM canonical_refs`)).toEqual(await rows(
        `SELECT catalog_canonical_ingredient_id(ingredient_id), ref_kind, ref_id FROM catalog_identity_read_refs WHERE deleted = false`,
      ));
      const panelIds = (await query(`SELECT cid FROM (${storyboardPanelMembersSql()}) pm WHERE board_id = $1`, [boardId])).rows.map((row) => row.cid);
      const perRow = (await query('SELECT catalog_canonical_ingredient_id(t.id) AS cid FROM unnest($1::text[]) AS t(id)', [sources])).rows.map((row) => row.cid);
      expect(panelIds.sort()).toEqual(perRow.sort());
      const survivors = [id['shared-to'], id['merged-to'], id.undone, id['chain-to']].sort();
      expect(panelIds).toEqual(survivors);

      expect((await ours('character')).find((s) => s.id === boardId))
        .toMatchObject({ count: 4, universeIds: [ids.universe, `${ids.universe}-b`] });
      const listed = async (filter) => (await listIngredients({ type: 'character', limit: 1000, ...filter }))
        .items.map((item) => item.id).filter((itemId) => all.includes(itemId)).sort();
      expect(await listed({ refKind: 'storyboard', refId: boardId })).toEqual(survivors);
      expect(await listed({ refKind: 'series', refId: ids.series })).toEqual([id['shared-to']]);
      expect(await listed({ refKind: 'universe', refId: ids.universe })).toEqual([id['chain-to'], id['merged-to'], id['shared-to']].sort());
      expect(await listed({ orphaned: true })).toEqual([id.undone]);
      // Everything left: the survivors with no ref. Sources never list.
      expect(await listed({ unlinked: true })).toEqual([id['undone-to']]);
    } finally {
      await query('DELETE FROM catalog_identity_operations WHERE id LIKE $1', [`${key}-op-%`]);
      await query('DELETE FROM catalog_ingredient_merges WHERE id LIKE $1', [`${key}-merge-%`]);
      await query('DELETE FROM storyboards WHERE id = $1', [boardId]);
      await query('DELETE FROM catalog_ingredient_refs WHERE ingredient_id = ANY($1)', [all]);
      await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [all]);
      await query('DELETE FROM universes WHERE id = $1', [`${ids.universe}-b`]);
    }
  });

  it('drafts a relative with the picked family as a visible block', async () => {
    __setStoryDepsForTests({ resolveProvider: async () => ({ provider: { id: 'example-api', enabled: true }, selectedModel: 'example-model' }),
      runPrompt: async () => ({ text: '{"name":"Example Mother","description":"Red hair."}' }) });
    const res = await draftStoryMember({ type: 'character', universeId: ids.universe, prompt: 'Her mother.', relations: [{ toId: ids.lead, kind: 'mother-of' }] });
    const family = res.promptAdditions.find((a) => a.id === 'family');
    expect(family.text).toBe('- The new character is the mother of Example Lead (character): Tall, red jacket.');
    expect(res.sentPrompt).toContain(`Family:\n${family.text}`);
    await expect(draftStoryMember({ type: 'character', prompt: 'x', relations: [{ toId: 'cat-chr-missing', kind: 'father-of' }] }))
      .rejects.toMatchObject({ status: 404 });
  });
});
