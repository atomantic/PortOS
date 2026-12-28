import { describe, expect, it } from 'vitest';
import { resolveFlyer } from './musicVideoFlyer.js';

describe('flyer top line', () => {
  it.each([
    ['a music video', undefined, 'New music video'],
    ['a film release', { kind: 'film', timelineId: 't1' }, 'New film'],
    ['another timeline release', { kind: 'timeline', timelineId: 't2' }, 'New video'],
  ])('reads %s as "%s"', (_label, source, kicker) => {
    expect(resolveFlyer({ name: 'Example', ...(source ? { source } : {}) }).kicker).toBe(kicker);
  });

  it('keeps the top line the director saved over the default', () => {
    const project = { name: 'Example', source: { kind: 'film', timelineId: 't1' }, publishKit: { flyer: { kicker: 'Premiere' } } };
    expect(resolveFlyer(project).kicker).toBe('Premiere');
  });
});
