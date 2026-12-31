import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  listCommissions: vi.fn(), listAnnotations: vi.fn(), listBoards: vi.fn(), listProjectFields: vi.fn(), listAssetPrompts: vi.fn(), listSketchTasteEvidence: vi.fn(), listFilmTakeOutcomes: vi.fn(),
}));
vi.mock('../creativeCommissions/store.js', () => ({ listCommissions: stores.listCommissions }));
vi.mock('../creativeSketches/store.js', () => ({ listSketchTasteEvidence: stores.listSketchTasteEvidence }));
vi.mock('../mediaAnnotations.js', () => ({ listAnnotations: stores.listAnnotations }));
vi.mock('../moodBoard/index.js', () => ({ listBoards: stores.listBoards }));
vi.mock('../musicVideo/projects/projects.js', () => ({ listProjectFields: stores.listProjectFields }));
vi.mock('../writersRoom/filmTakeUsage.js', () => ({ listFilmTakeOutcomes: stores.listFilmTakeOutcomes }));
vi.mock('../mediaAssetIndex/db.js', () => ({ listAssetPrompts: stores.listAssetPrompts }));
const creative = vi.hoisted(() => ({ getTrack: vi.fn(), listTracks: vi.fn(), getDawSession: vi.fn(), getRun: vi.fn(), getCodeAnimationJobRecord: vi.fn() }));
vi.mock('../tracks/index.js', () => ({ getTrack: creative.getTrack, listTracks: creative.listTracks }));
vi.mock('../dawSessions/index.js', () => ({ getDawSession: creative.getDawSession }));
vi.mock('../htmlPages/db.js', () => ({ getRun: creative.getRun }));
vi.mock('../codeAnimation/jobStore.js', () => ({ getCodeAnimationJobRecord: creative.getCodeAnimationJobRecord }));

const { readTasteReactions, sketchReaction, MAX_ROWS_PER_GROUP } = await import('./tasteReactions.js');

const day = (n) => `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const project = (over) => ({ id: 'mv-1', name: 'Example film', status: 'complete', completion: null, renderHistoryId: 'r-1',
  concept: { prompt: null, style: null }, assetMarks: null, posts: null, takes: [], ...over });
const take = (assetId, over) => ({ sceneId: 's-1', kind: 'video', assetId, createdAt: day(2), note: null, status: 'candidate', selected: false, ...over });
const byKey = (reactions, key) => reactions.find((row) => row.key === key);
const stateOf = (sources, source) => sources.find((entry) => entry.source === source);

beforeEach(() => {
  stores.listCommissions.mockResolvedValue([]);
  stores.listAnnotations.mockResolvedValue({});
  stores.listBoards.mockResolvedValue([]);
  stores.listProjectFields.mockResolvedValue([]);
  stores.listSketchTasteEvidence.mockResolvedValue([]);
  stores.listFilmTakeOutcomes.mockResolvedValue([]);
  creative.listTracks.mockResolvedValue([]);
  stores.listAssetPrompts.mockImplementation(async (keys) => new Map(keys.map((key) => [key, { prompt: `prompt of ${key}`, createdAt: day(1) }])));
});

describe('readTasteReactions', () => {
  it('reads commission likes and dislikes with their notes', async () => {
    stores.listCommissions.mockResolvedValue([{ id: 'c-1', name: 'Morning clip', targetAbility: 'video', brief: { intent: 'worn tape footage' }, feedback: [
      { id: 'cfeedback-run-1', runId: 'run-1', rating: 'down', note: 'The motion is too stiff', tags: [], at: day(3) },
      { id: 'cfeedback-run-2', runId: 'run-2', rating: 1, note: '', tags: ['warmer'], at: day(4) },
    ] }]);
    const { reactions, sources } = await readTasteReactions();
    expect(reactions).toEqual([
      expect.objectContaining({ key: 'commission:run-2', verdict: 'like', note: 'Asked for: warmer' }),
      { key: 'commission:run-1', verdict: 'dislike', strength: 3, domain: 'video', source: 'commission', at: day(3), subject: 'worn tape footage',
        note: 'The motion is too stiff', link: '/creative-commission/c-1?run=run-1', context: 'Morning clip' },
    ]);
    expect(stateOf(sources, 'commission')).toEqual({ source: 'commission', state: 'ready', count: 2 });
  });

  it('reads stars, ratings and notes on media with the prompt of the item', async () => {
    stores.listAnnotations.mockResolvedValue({
      'image:a.png': { own: { starred: true, note: '', updatedAt: day(5) }, others: [] },
      'video:v-1': { own: { starred: false, rating: 'bad', note: '', updatedAt: day(4) }, others: [] },
      'image:b.png': { own: null, others: [{ starred: false, rating: 'good', note: 'This light', updatedAt: day(3) }] },
      'image-ref:c.png': { own: { starred: true, note: '', updatedAt: day(2) }, others: [] },
    });
    stores.listAssetPrompts.mockResolvedValue(new Map([['image:a.png', { prompt: 'soft window light' }], ['video:v-1', { prompt: 'fast whip pan' }]]));
    const { reactions, sources } = await readTasteReactions();
    expect(reactions.map(({ key, verdict, strength, domain, subject }) => [key, verdict, strength, domain, subject])).toEqual([
      ['image:a.png', 'like', 2, 'image', 'soft window light'],
      ['video:v-1', 'dislike', 3, 'video', 'fast whip pan'],
      ['image:b.png', 'like', 3, 'image', ''],
    ]);
    expect(reactions[0].link).toBe('/media/history?preview=image%3Aa.png');
    // The starred reference has no text to learn from, so it is counted only.
    expect(stateOf(sources, 'annotation').count).toBe(4);
  });

  it('reads ratings on tracks, DAW projects, HTML pages and animations from their own stores', async () => {
    const rated = (rating, note = '') => ({ own: { starred: false, rating, note, updatedAt: day(6) }, others: [] });
    stores.listAnnotations.mockResolvedValue({
      'track:t-1': rated('good'),
      'daw-project:s-1': rated('good', 'Tight groove'),
      'html-page:htmlpages-1~1': rated('bad'),
      // Page 1 was rated, then regenerated: the rating stays evidence but no longer links to the new page.
      'html-page:htmlpages-1~0~old': rated('bad'),
      'code-animation:job-1': rated('good'),
      'track:gone': rated('good'),
    });
    creative.getTrack.mockImplementation(async (id) => (id === 't-1'
      ? { id, title: 'Night drive', prompt: 'warm synth pop', engine: 'suno' }
      : null));
    creative.getDawSession.mockResolvedValue({ id: 's-1', title: 'Sketch', lanes: [{ name: 'Bass' }] });
    creative.getRun.mockResolvedValue({ id: 'htmlpages-1', modelId: 'm-1', themes: ['a', 'a pricing page'], pages: [{ finishedAt: '2026-12-01T00:00:00Z' }, {}] });
    creative.getCodeAnimationJobRecord.mockResolvedValue({ id: 'job-1', title: 'Orbit', input: { concept: 'planets circle a lamp' } });
    const { reactions } = await readTasteReactions();
    const rows = Object.fromEntries(reactions.map((row) => [row.key, [row.verdict, row.domain, row.subject, row.link]]));
    expect(rows).toEqual({
      'track:t-1': ['like', 'music', 'Night drive. warm synth pop. Engine: suno', '/music/tracks/t-1'],
      'daw-project:s-1': ['like', 'music', 'Sketch. Lanes: Bass', '/music/daw/s-1'],
      'html-page:htmlpages-1~1': ['dislike', 'image', 'a pricing page. Model: m-1', '/html-pages/gallery/htmlpages-1/2'],
      'html-page:htmlpages-1~0~old': ['dislike', 'image', 'a. Model: m-1. An earlier attempt, since regenerated', null],
      'code-animation:job-1': ['like', 'video', 'Orbit. planets circle a lamp', '/code-animation/job-1'],
    });
    expect(byKey(reactions, 'daw-project:s-1').note).toBe('Tight groove');
    expect(stores.listAssetPrompts).not.toHaveBeenCalled();
  });

  it('keeps a rated creative item\'s note when its store cannot be read', async () => {
    stores.listAnnotations.mockResolvedValue({ 'track:t-1': { own: { starred: false, rating: 'bad', note: 'Flat mix', updatedAt: day(6) }, others: [] } });
    creative.getTrack.mockRejectedValue(new Error('db down'));
    const { reactions, sources } = await readTasteReactions();
    expect(reactions).toEqual([expect.objectContaining({ key: 'track:t-1', verdict: 'dislike', note: 'Flat mix', subject: '', link: null })]);
    expect(stateOf(sources, 'annotation')).toMatchObject({ state: 'ready', incomplete: true });
  });

  it('keeps a deleted creative item out of the way without marking its source incomplete', async () => {
    stores.listAnnotations.mockResolvedValue({ 'track:gone': { own: { starred: false, rating: 'bad', note: '', updatedAt: day(6) }, others: [] } });
    creative.getTrack.mockResolvedValue(null);
    const { reactions, sources } = await readTasteReactions();
    expect(reactions).toEqual([]);
    expect(stateOf(sources, 'annotation')).toEqual({ source: 'annotation', state: 'ready', count: 1 });
  });

  it('reads a board as its composed look, its reference kit and its pins', async () => {
    stores.listBoards.mockResolvedValue([{ id: 'b-1', name: 'Night drive', style: { prompt: 'halated neon on wet glass', composedAt: day(6) },
      taste: { feels: 'tender', rules: ['One light source'], avoid: ['clean edges'], extractedAt: day(5) },
      items: [
        { id: 'i-1', type: 'video', mediaKey: 'video:v-9.mp4', createdAt: day(4) },
        { id: 'i-2', type: 'image', imageUrl: '/data/images/pin.jpg', analysis: { prompt: 'a dim hallway' }, createdAt: day(3) },
        { id: 'i-3', type: 'image', imageUrl: '/data/images/frame.jpg', caption: 'Frame 4/16', createdAt: day(3) },
        { id: 'i-4', type: 'text', text: 'a loose note' },
      ] }]);
    const { reactions, sources } = await readTasteReactions();
    expect(reactions).toEqual([
      expect.objectContaining({ key: 'board:b-1', strength: 2, subject: 'halated neon on wet glass', link: '/mood-boards/b-1', context: 'Night drive', whole: true }),
      expect.objectContaining({ key: 'board:b-1:kit', whole: true, subject: 'tender. One light source', note: 'Avoids: clean edges' }),
      expect.objectContaining({ key: 'video:v-9', strength: 2, domain: 'video', subject: 'prompt of video:v-9', link: '/mood-boards/b-1' }),
      expect.objectContaining({ key: 'board:b-1:i-2', strength: 1, subject: 'a dim hallway' }),
    ]);
    expect(stateOf(sources, 'board').count).toBe(5);
  });

  it('reads music video marks, take notes, picks in finished videos and release notes', async () => {
    stores.listProjectFields.mockResolvedValue([
      project({
        assetMarks: { 'image:good.png': 'ingredient', 'video:gone': 'bad' },
        posts: { x: { reception: 'poor', notes: 'Nobody watched past ten seconds', ratedAt: day(8) }, youtube: { url: 'https://example.com' } },
        concept: { style: 'ink on paper', prompt: 'a walk home' },
        takes: [take('v-1', { selected: true }), take('v-2', { note: 'The walk is too stiff', status: 'rejected', createdAt: day(3) }), take('v-3')],
      }),
      project({ id: 'mv-2', status: 'draft', takes: [take('v-8', { selected: true }), take('v-9')] }),
      // The only take of a shot was never picked over another one.
      project({ id: 'mv-3', takes: [take('v-10', { selected: true }), take('v-11', { sceneId: 's-2' }), take('i-1.png', { kind: 'image' })] }),
    ]);
    const { reactions, sources } = await readTasteReactions();
    expect(byKey(reactions, 'image:good.png')).toMatchObject({ source: 'mark', verdict: 'like', strength: 2, context: 'Example film' });
    // Its take left the board, so the media index dates the mark.
    expect(byKey(reactions, 'video:gone')).toMatchObject({ source: 'mark', verdict: 'dislike', strength: 1, at: day(1) });
    expect(byKey(reactions, 'video:v-2')).toMatchObject({ source: 'mark', verdict: 'dislike', strength: 1, note: 'The walk is too stiff' });
    expect(byKey(reactions, 'video:v-1')).toMatchObject({ source: 'pick', verdict: 'picked', strength: 1 });
    expect(byKey(reactions, 'release:mv-1:x')).toMatchObject({ source: 'release', verdict: 'dislike', strength: 3, link: '/music-video/mv-1/publish',
      subject: 'Received as poor on x. Example film. ink on paper. a walk home', note: 'Nobody watched past ten seconds' });
    expect(byKey(reactions, 'video:v-10')).toBeUndefined();
    expect(byKey(reactions, 'video:v-8')).toBeUndefined();
    expect(sources.filter(({ source }) => ['mark', 'pick', 'release'].includes(source)).map(({ count }) => count)).toEqual([3, 1, 1]);
  });

  it('takes a rejection for its look as a dislike and a rejection for a render fault as nothing', async () => {
    const rejected = (assetId, reasons, over) => take(assetId, { status: 'rejected', reasons, ...over });
    stores.listProjectFields.mockResolvedValue([project({
      assetMarks: { 'video:v-2': 'bad', 'video:v-3': 'bad' },
      takes: [rejected('v-1', ['wrong-era-or-look'], { note: 'Too modern' }), rejected('v-2', ['talking-mouth'], { note: 'She talks' }), take('v-3', { reasons: ['extra-people', 'wrong-era-or-look'] })],
    })]);
    stores.listFilmTakeOutcomes.mockResolvedValue([{ id: 'w-1', name: 'Example screenplay', takes: [
      { kind: 'image', assetId: 'modern.png', status: 'rejected', reasons: ['wrong-era-or-look'] }, { kind: 'video', assetId: 'talks', status: 'rejected', reasons: ['talking-mouth'] },
    ] }]);
    const { reactions } = await readTasteReactions();
    expect(reactions.map(({ key, source, verdict, strength, note }) => [key, source, verdict, strength, note]).sort()).toEqual([
      ['image:modern.png', 'film', 'dislike', 2, 'Rejected for: wrong era or look'],
      ['video:v-1', 'mark', 'dislike', 2, 'Rejected for: wrong era or look. Too modern'],
      ['video:v-3', 'mark', 'dislike', 2, 'Rejected for: wrong era or look'],
    ]);
  });

  it('gives a media item one row, the strongest, and never a weaker note as if the user said it about their rating', async () => {
    stores.listAnnotations.mockResolvedValue({ 'video:v-1': { own: { starred: false, rating: 'good', note: '', updatedAt: day(4) }, others: [] } });
    stores.listProjectFields.mockResolvedValue([project({
      assetMarks: { 'video:v-2': 'bad' }, takes: [take('v-1', { selected: true, note: 'Replaced by draft 3' }), take('v-2', { note: 'The walk is too stiff', status: 'rejected' })],
    })]);
    const { reactions } = await readTasteReactions();
    expect(reactions.map(({ key, source, verdict, strength, note }) => [key, source, verdict, strength, note])).toEqual([
      ['video:v-1', 'annotation', 'like', 3, ''], ['video:v-2', 'mark', 'dislike', 1, 'The walk is too stiff'],
    ]);
  });

  it('keeps the look of a board when newer pins fill its share', async () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `i-${i}`, type: 'image', mediaKey: `image:${i}.png`, createdAt: day(9) }));
    stores.listBoards.mockResolvedValue([{ id: 'b-1', name: 'Night drive', style: { prompt: 'halated neon', composedAt: day(2) }, items }]);
    const { reactions } = await readTasteReactions();
    expect(reactions).toHaveLength(MAX_ROWS_PER_GROUP);
    expect(byKey(reactions, 'board:b-1')).toMatchObject({ subject: 'halated neon' });
  });

  it('adds at most 20 rows for one project with 1,600 marks, the strongest first', async () => {
    const assetMarks = Object.fromEntries(Array.from({ length: 1600 }, (_, i) => [`video:v-${i}`, i < 5 ? 'ingredient' : 'bad']));
    stores.listProjectFields.mockResolvedValue([project({ assetMarks }), project({ id: 'mv-2', assetMarks: { 'image:other.png': 'ingredient' } })]);
    const { reactions, sources } = await readTasteReactions({ limit: 5000 });
    expect(reactions).toHaveLength(MAX_ROWS_PER_GROUP + 1);
    expect(reactions.filter((row) => row.strength === 2)).toHaveLength(6);
    expect(stateOf(sources, 'mark').count).toBe(1601);
  });

  it('keeps only what is newer than `since`', async () => {
    stores.listAnnotations.mockResolvedValue({
      'image:old.png': { own: { starred: true, note: '', updatedAt: day(1) }, others: [] },
      'image:new.png': { own: { starred: true, note: '', updatedAt: day(9) }, others: [] },
    });
    const { reactions, sources } = await readTasteReactions({ since: day(5) });
    expect(reactions.map(({ key }) => key)).toEqual(['image:new.png']);
    expect(stateOf(sources, 'annotation').count).toBe(1);
  });

  it('dates a pick by when the video was finished, not when the take was made', async () => {
    stores.listAssetPrompts.mockResolvedValue(new Map([['video:v-1', { prompt: 'a slow turn', createdAt: day(2) }], ['video:final', { prompt: null, createdAt: day(20) }]]));
    stores.listProjectFields.mockResolvedValue([project({ renderHistoryId: 'final', takes: [take('v-1', { selected: true }), take('v-2')] })]);
    const { reactions } = await readTasteReactions({ since: day(10) });
    expect(reactions).toEqual([expect.objectContaining({ key: 'video:v-1', verdict: 'picked', subject: 'a slow turn', at: day(20) })]);
  });

  it('reads thumbs and notes on music takes, dated by when they were judged', async () => {
    creative.listTracks.mockResolvedValue([{ id: 't-1', title: 'Night drive', renders: [
      { id: 'r-1', rating: 'down', note: 'Too busy in the drums', prompt: 'busy breakbeat', engine: 'suno', createdAt: day(1), ratedAt: day(9) },
      { id: 'r-2', rating: 'up', authoredPrompt: 'sparse synth pop', prompt: 'expanded', codeProvenance: { language: 'synth' }, createdAt: day(2) },
      { id: 'r-3', prompt: 'never judged', createdAt: day(3) },
    ] }]);
    const { reactions, sources } = await readTasteReactions({ since: day(5) });
    expect(reactions).toEqual([expect.objectContaining({
      key: 'take:t-1:r-1', verdict: 'dislike', strength: 3, domain: 'music', at: day(9), note: 'Too busy in the drums',
      subject: 'Night drive. busy breakbeat. Engine: suno', link: '/music/tracks/t-1', context: 'Night drive',
    })]);
    expect(stateOf(sources, 'take')).toEqual({ source: 'take', state: 'ready', count: 1 });
    const all = (await readTasteReactions()).reactions;
    expect(byKey(all, 'take:t-1:r-2')).toMatchObject({ verdict: 'like', subject: 'Night drive. sparse synth pop. Engine: synth' });
    expect(byKey(all, 'take:t-1:r-3')).toBeUndefined();
  });

  it.each([
    ['commission', 'listCommissions', ['commission']],
    ['annotation', 'listAnnotations', ['annotation']],
    ['board', 'listBoards', ['board']],
    ['project', 'listProjectFields', ['mark', 'pick', 'release']],
    ['sketch', 'listSketchTasteEvidence', ['sketch']],
  ])('reports a broken %s store as unavailable and still reads the rest', async (_name, method, broken) => {
    stores.listAnnotations.mockResolvedValue({ 'image:a.png': { own: { starred: true, note: '', updatedAt: day(5) }, others: [] } });
    stores.listBoards.mockResolvedValue([{ id: 'b-1', name: 'Board', style: { prompt: 'a look', composedAt: day(1) }, items: [] }]);
    stores[method].mockRejectedValue(new Error('store is down'));
    const { reactions, sources } = await readTasteReactions();
    expect(sources.filter(({ state }) => state === 'unavailable').map(({ source }) => source)).toEqual(broken);
    expect(reactions.length).toBeGreaterThan(0);
  });

  it('reports the sources that need media prompts as unavailable when the index is down', async () => {
    stores.listAnnotations.mockResolvedValue({ 'image:a.png': { own: { starred: true, note: '', updatedAt: day(5) }, others: [] } });
    stores.listBoards.mockResolvedValue([{ id: 'b-1', name: 'Board', style: { prompt: 'a look', composedAt: day(1) }, items: [] }]);
    stores.listAssetPrompts.mockRejectedValue(new Error('index is down'));
    const { reactions, sources } = await readTasteReactions();
    expect(stateOf(sources, 'annotation').state).toBe('unavailable');
    expect(reactions.map(({ key }) => key)).toEqual(['board:b-1']);
  });
});

describe('sketches as evidence', () => {
  const sketch = { id: 'k-1', title: 'Paper boat', kind: 'image', status: 'ready', source: 'commission', source_id: 'c-1', run_id: 'run-1',
    media_key: 'image:k.png', premise: 'a boat in a gutter', excerpt: null, updated_at: day(2) };
  it.each([
    ['good rating', { rating: 'good', rated_at: day(3) }, { key: 'image:k.png', verdict: 'like', strength: 3, at: day(3), domain: 'image', link: '/creative-commission?sketch=k-1' }],
    ['bad rating', { rating: 'bad' }, { verdict: 'dislike', strength: 3 }],
    ['kept idea draft', { kind: 'text', media_key: null, status: 'kept', source: 'idea', source_id: null, run_id: null },
      { key: 'sketch:k-1', verdict: 'like', strength: 2, domain: 'text', link: '/creative-commission?sketch=k-1' }],
    ['parked', { status: 'parked' }, { verdict: 'dislike', strength: 1 }],
  ])('reads a %s', (_name, over, expected) => {
    expect(sketchReaction({ ...sketch, ...over })).toMatchObject({ subject: 'Paper boat. a boat in a gutter', ...expected });
  });
  it('keeps explicit deleted-sketch feedback without linking to erased content', () => {
    const gone = { ...sketch, id: 'deleted', status: 'deleted', source_id: 'commission-1', run_id: 'run-1', kind: 'text', media_key: null, rating: 'bad', note: 'Less purple prose' };
    expect(sketchReaction(gone)).toMatchObject({ verdict: 'dislike', domain: 'text', note: 'Less purple prose', link: '/creative-commission/commission-1?run=run-1' });
    expect(sketchReaction({ ...gone, rating: null, note: null })).toBeNull();
  });
  it('ignores a sketch the user has not judged', () => expect(sketchReaction(sketch)).toBeNull());

  it('reads each rated sketch of a run once, although its rating is also a reaction of the commission', async () => {
    const tune = { ...sketch, id: 'k-2', title: 'Slow lift', kind: 'synth', media_key: 'track:t-1', premise: 'a lift that hums', rating: 'bad', note: 'Too sweet', rated_at: day(4) };
    stores.listSketchTasteEvidence.mockResolvedValue([{ ...sketch, rating: 'good', note: '', rated_at: day(3) }, tune, { ...sketch, id: 'k-3', media_key: 'image:unrated.png' }]);
    stores.listCommissions.mockResolvedValue([{ id: 'c-1', name: 'Morning sketches', targetAbility: 'image', brief: { intent: '' }, feedback: [
      { id: 'cfeedback-k-1', runId: 'run-1', rating: 'up', note: '', tags: [], at: day(3) },
      { id: 'cfeedback-k-2', runId: 'run-1', rating: 'down', note: 'Too sweet', tags: [], at: day(4) },
    ] }]);
    const { reactions, sources } = await readTasteReactions();
    expect(reactions).toEqual([
      expect.objectContaining({ source: 'sketch', key: 'sketch:k-2', verdict: 'dislike', domain: 'music', subject: 'Slow lift. a lift that hums', note: 'Too sweet' }),
      expect.objectContaining({ source: 'sketch', key: 'image:k.png', verdict: 'like', domain: 'image' }),
    ]);
    expect([stateOf(sources, 'commission').count, stateOf(sources, 'sketch').count]).toEqual([0, 2]);
  });
});
