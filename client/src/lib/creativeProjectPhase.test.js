import { describe, expect, it } from 'vitest';
import {
  buildCreativeRows, CREATIVE_SUITES, creativeFilmGlance, creativeNextStepText, creativeProjectPath, creativeProjectPhase, creativeProjectStatusLabel,
  indexThreadsByRecord, threadForProject,
} from './creativeProjectPhase.js';

const LOCKED_STEPS = Object.fromEntries(['idea', 'universeAesthetic', 'plotArc', 'readerMap', 'characters', 'issues', 'production']
  .map((id) => [id, { status: 'locked', locked: true }]));

describe('creativeProjectPhase', () => {
  it.each([
    ['music-video', { runAwaiting: true }, 'waiting-on-you'],
    ['music-video', { runAwaiting: false }, 'active'],
    ['music-video', { runInterrupted: true, runAwaiting: false }, 'waiting-on-you'],
    ['music-video', { runInterrupted: true, isCompleted: true }, 'done'],
    ['music-video', { runInterrupted: true, libraryArchived: true }, 'parked'],
    ['music-video', { isCompleted: true, runAwaiting: true }, 'done'],
    ['music-video', { libraryArchived: true }, 'parked'],
    ['creative-director', { status: 'paused' }, 'waiting-on-you'],
    ['creative-director', { status: 'failed' }, 'waiting-on-you'],
    ['creative-director', { status: 'rendering' }, 'active'],
    ['creative-director', { status: 'complete' }, 'done'],
    ['creative-director', { status: 'draft' }, 'active'],
    ['film', { status: 'drafting' }, 'active'],
    ['film', { status: 'failed' }, 'active'],
    ['film', { status: 'complete' }, 'done'],
    ['film', { status: 'archived' }, 'parked'],
    ['pipeline-issue', { status: 'draft' }, 'active'],
    ['pipeline-issue', { status: 'running' }, 'active'],
    ['pipeline-issue', { status: 'needs-review' }, 'waiting-on-you'],
    ['pipeline-issue', { status: 'shipped' }, 'done'],
    ['code-animation', { kind: 'film' }, 'active'],
    ['story-builder', { currentStep: 'plotArc', steps: { plotArc: { status: 'in-progress' } } }, 'active'],
    ['story-builder', { currentStep: 'plotArc', steps: { plotArc: { status: 'pending' } } }, 'active'],
    ['story-builder', { currentStep: 'characters', steps: { characters: { status: 'ready' } } }, 'waiting-on-you'],
    ['story-builder', { currentStep: 'production', steps: { ...LOCKED_STEPS, production: { status: 'ready', locked: false } } }, 'waiting-on-you'],
    ['story-builder', { currentStep: 'production', steps: LOCKED_STEPS }, 'done'],
  ])('%s %j is %s', (suite, project, phase) => {
    expect(creativeProjectPhase(suite, project)).toBe(phase);
  });
});

describe('creativeProjectStatusLabel and path', () => {
  it('labels a Music Video by stage and the others by status', () => {
    expect(creativeProjectStatusLabel('music-video', { stage: 'cast-sets' })).toBe('Look');
    expect(creativeProjectStatusLabel('music-video', { stage: 'cast-sets', runInterrupted: true })).toBe('Run interrupted · Look');
    expect(creativeProjectStatusLabel('music-video', { runInterrupted: true })).toBe('Run interrupted');
    expect(creativeProjectStatusLabel('film', { status: 'revision' })).toBe('Revision');
    expect(creativeProjectStatusLabel('creative-director', { status: 'paused' })).toBe('Paused');
    expect(creativeProjectStatusLabel('pipeline-issue', { status: 'needs-review' })).toBe('Needs review');
    expect(creativeProjectStatusLabel('pipeline-issue', { status: 'draft' })).toBe('Draft');
    expect(creativeProjectStatusLabel('code-animation', { kind: 'film' })).toBeNull();
    expect(creativeProjectStatusLabel('story-builder', { currentStep: 'readerMap' })).toBe('Reader Map');
    expect(creativeProjectStatusLabel('story-builder', { currentStep: 'bogus' })).toBeNull();
  });

  it('links each suite to the project', () => {
    expect(creativeProjectPath('music-video', { id: 'mv 1', stage: 'board' })).toBe('/music-video/mv%201/board');
    expect(creativeProjectPath('music-video', { id: 'mv1' })).toBe('/music-video/mv1');
    expect(creativeProjectPath('film', { id: 'w1' })).toBe('/film/w1');
    expect(creativeProjectPath('creative-director', { id: 'cd1' })).toBe('/creative-director/cd1/overview');
    expect(creativeProjectPath('pipeline-issue', { id: 'iss-1' })).toBe('/pipeline/issues/iss-1/concept');
    expect(creativeProjectPath('code-animation', { id: 'f 1' })).toBe('/code-animation/production/films/f%201/shots');
    expect(creativeProjectPath('story-builder', { id: 'stb-1' })).toBe('/story-builder/stb-1');
  });
});

describe('buildCreativeRows', () => {
  it('drops done and parked, then orders waiting-on-you first and newest next', () => {
    const rows = buildCreativeRows({
      'music-video': [
        { id: 'mv-old', updatedAt: '2026-01-01T00:00:00Z' },
        { id: 'mv-wait', runAwaiting: true, updatedAt: '2025-01-01T00:00:00Z' },
      ],
      film: [
        { id: 'f-new', status: 'drafting', updatedAt: '2026-06-01T00:00:00Z' },
        { id: 'f-done', status: 'complete', updatedAt: '2026-09-01T00:00:00Z' },
        { id: 'f-arch', status: 'archived', updatedAt: '2026-09-01T00:00:00Z' },
      ],
      'creative-director': [{ id: 'cd-paused', status: 'paused', updatedAt: '2025-06-01T00:00:00Z' }],
    });
    expect(rows.map((r) => r.project.id)).toEqual(['cd-paused', 'mv-wait', 'f-new', 'mv-old']);
  });
});

describe('threads by record', () => {
  const NOW = Date.parse('2026-12-20T12:00:00Z');
  const thread = (over) => ({ id: 't', title: 'Title', status: 'open', refs: [], ...over });

  it('indexes by kind and id, keeping the first thread unless a later one is overdue', () => {
    const first = thread({ id: 't-1', refs: [{ kind: 'issue', id: 'i1' }] });
    const overdue = thread({ id: 't-2', dueAt: '2026-12-01T00:00:00Z', refs: [{ kind: 'issue', id: 'i1' }, { kind: 'music-video', id: 'm1' }] });
    const index = indexThreadsByRecord([first, overdue], NOW);
    expect(threadForProject(index, 'pipeline-issue', { id: 'i1' }).id).toBe('t-2');
    expect(threadForProject(index, 'music-video', { id: 'm1' }).id).toBe('t-2');
    expect(threadForProject(index, 'film', { id: 'i1' })).toBeNull();
    expect(threadForProject(indexThreadsByRecord([overdue, first], NOW), 'pipeline-issue', { id: 'i1' }).id).toBe('t-2');
  });

  it('files a legacy ref spelling under its canonical kind and tolerates malformed threads', () => {
    const index = indexThreadsByRecord([thread({ refs: [{ kind: 'writersRoom', id: 'w1' }, null, {}] }), null, { refs: 'x' }], NOW);
    expect([...index.keys()]).toContain('writers-room:w1');
  });

  it('returns null from the index when threads could not be read', () => {
    expect(threadForProject(null, 'film', { id: 'w1' })).toBeNull();
  });

  it('reads the next action, else the waiting-on blocker, else the thread title', () => {
    expect(creativeNextStepText(thread({ nextAction: 'Cut verse two' }))).toBe('Cut verse two');
    expect(creativeNextStepText(thread({ status: 'waiting', waitingOn: 'the colorist' }))).toBe('Waiting on the colorist');
    expect(creativeNextStepText(thread({ title: 'Finish the edit' }))).toBe('Finish the edit');
  });

  it('puts an overdue thread ahead of waiting-on-you, then newest, and does not lift done work', () => {
    const index = indexThreadsByRecord([
      thread({ id: 't-1', dueAt: '2026-12-01T00:00:00Z', refs: [{ kind: 'code-animation-film', id: 'f-old' }] }),
      thread({ id: 't-2', dueAt: '2026-12-01T00:00:00Z', refs: [{ kind: 'issue', id: 'i-shipped' }] }),
      thread({ id: 't-3', dueAt: '2027-01-01T00:00:00Z', refs: [{ kind: 'story-builder', id: 's-new' }] }),
    ], NOW);
    const rows = buildCreativeRows({
      'pipeline-issue': [
        { id: 'i-wait', status: 'needs-review', updatedAt: '2026-12-19T00:00:00Z' },
        { id: 'i-shipped', status: 'shipped', updatedAt: '2026-12-19T00:00:00Z' },
      ],
      'code-animation': [{ id: 'f-old', updatedAt: '2026-01-01T00:00:00Z' }],
      'story-builder': [{ id: 's-new', currentStep: 'idea', steps: {}, updatedAt: '2026-12-20T00:00:00Z' }],
    }, index, NOW);
    expect(rows.map((r) => r.project.id)).toEqual(['f-old', 'i-wait', 's-new']);
    expect(rows.map((r) => r.overdue)).toEqual([true, false, false]);
    expect(rows.map((r) => r.waiting)).toEqual([true, true, false]);
  });
});

describe('creativeFilmGlance', () => {
  it('gives the poster path and a picture-coverage line, and nothing without a summary', () => {
    const film = { shots: 12, runtimeSec: 60, poster: 'a b.png', byStatus: { none: 4, still: 8 } };
    expect(creativeFilmGlance({ film })).toEqual({ poster: '/data/images/a%20b.png', detail: '8 of 12 shots have a picture' });
    expect(creativeFilmGlance({ film: { ...film, shots: 1, byStatus: { none: 0, still: 1 } } }).detail).toBe('1 of 1 shot has a picture');
    expect(creativeFilmGlance({ film: { ...film, poster: null } }).poster).toBeNull();
    expect(creativeFilmGlance({})).toBeNull();
    expect(creativeFilmGlance({ film: { shots: 0, runtimeSec: 0 } })).toBeNull();
  });
});

describe('storyboards and finished code-animation films', () => {
  it('lists a storyboard as in flight, linked to its own page', () => {
    expect(creativeProjectPhase('storyboard', { id: 'sb1', name: 'Board' })).toBe('active');
    expect(creativeProjectPath('storyboard', { id: 'sb1' })).toBe('/storyboards/sb1');
    expect(CREATIVE_SUITES.storyboard).toBe('Storyboard');
  });

  it('marks a code-animation film done once its accepted final is settled, and back to active after an edit', () => {
    const finishedAt = '2026-12-20T10:00:00.000Z';
    expect(creativeProjectPhase('code-animation', { finished: true, finishedAt, updatedAt: '2026-12-20T10:00:03.000Z' })).toBe('done');
    expect(creativeProjectPhase('code-animation', { finished: true, finishedAt, updatedAt: '2026-12-20T11:00:00.000Z' })).toBe('active');
    expect(creativeProjectPhase('code-animation', { finished: false, updatedAt: finishedAt })).toBe('active');
  });

  it('sorts a pinned thread above newer unpinned rows that need no action', () => {
    const newer = { id: 'new', updatedAt: '2026-12-20T12:00:00.000Z' };
    const older = { id: 'pinned', updatedAt: '2026-12-01T00:00:00.000Z' };
    const thread = { id: 't-pin', status: 'open', pinned: true, refs: [{ kind: 'work', id: 'pinned' }] };
    const index = indexThreadsByRecord([thread]);
    const rows = buildCreativeRows({ film: [newer, older] }, index);
    expect(rows.map((row) => row.project.id)).toEqual(['pinned', 'new']);
    const unpinned = buildCreativeRows({ film: [newer, older] }, indexThreadsByRecord([]));
    expect(unpinned.map((row) => row.project.id)).toEqual(['new', 'pinned']);
  });
});
