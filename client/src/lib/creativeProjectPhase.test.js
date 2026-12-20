import { describe, expect, it } from 'vitest';
import { buildCreativeRows, creativeProjectPath, creativeProjectPhase, creativeProjectStatusLabel } from './creativeProjectPhase.js';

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
  });

  it('links each suite to the project', () => {
    expect(creativeProjectPath('music-video', { id: 'mv 1', stage: 'board' })).toBe('/music-video/mv%201/board');
    expect(creativeProjectPath('music-video', { id: 'mv1' })).toBe('/music-video/mv1');
    expect(creativeProjectPath('film', { id: 'w1' })).toBe('/film/w1');
    expect(creativeProjectPath('creative-director', { id: 'cd1' })).toBe('/creative-director/cd1/overview');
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
