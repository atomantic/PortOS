import { describe, expect, it } from 'vitest';
import { itemPath } from './itemPath.js';

describe('World Builder item path', () => {
  it('chooses the first missing usable input, keeps partial measurements and ignores the verdict of a usable model', () => {
    const item = { pictures: {}, maps: [] };
    expect(itemPath(item)).toMatchObject({ action: 'edit', next: { kind: 'input' } });
    item.description = 'A small yellow fish.';
    expect(itemPath(item)).toMatchObject({ action: 'prepare', next: { kind: 'view', view: 'front' } });
    item.imageKey = 'fish.png';
    for (const view of ['front', 'side', 'back']) {
      expect(itemPath(item).next.view).toBe(view);
      item.pictures[view] = view;
    }
    for (const view of ['front', 'side', 'back']) {
      for (const type of ['depth', 'normals']) {
        const map = { view, type, ok: false };
        item.maps.push(map);
        expect(itemPath(item).next).toMatchObject({ kind: 'map', view, type });
        map.ok = true;
      }
    }
    expect(itemPath(item).next.kind).toBe('size');
    item.dimensions = { widthM: 0.2 };
    expect(itemPath(item)).toMatchObject({ status: 'Ready to build', next: { kind: 'build' } });
    item.model = { findings: [{}, {}] };
    expect(itemPath(item)).toMatchObject({ next: { kind: 'done' }, action: 'show', status: 'Model ready. The check suggests 2 changes' });
    expect(itemPath(item, [], 0, { rebuild: true }).next.kind).toBe('build');
    expect(itemPath({ ...item, model: { ...item.model, needsCopy: true } })).toMatchObject({ action: 'save', next: { kind: 'save' } });
    item.model.stale = true;
    expect(itemPath(item).next.kind).toBe('build');
  });

  it('offers Stop only during active work and keeps failure and restart reasons with the retry', () => {
    const item = { description: 'Small fish', pictures: {}, maps: [] };
    const job = { id: 'one', status: 'queued' };
    expect(itemPath(item, [job])).toMatchObject({ status: 'Waiting in line', action: 'stop', activeId: 'one' });
    Object.assign(job, { status: 'running', startedAt: '2026-01-01T00:00:00Z', attempts: [{}] });
    expect(itemPath(item, [job], Date.parse('2026-01-01T00:12:00Z')).status).toBe('Building, second try, 12 min');
    expect(itemPath(item, [{ ...job, status: 'failed', error: 'PortOS restarted.' }])).toMatchObject({
      status: 'Stopped: PortOS restarted.', action: 'prepare', activeId: null,
    });
  });
});
