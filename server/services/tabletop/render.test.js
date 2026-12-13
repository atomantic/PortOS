/**
 * "Render missing art" must not re-queue components that already have a render in flight.
 */

import { describe, expect, it } from 'vitest';
import { selectComponentsToRender } from './render.js';

const component = (id, extra = {}) => ({
  id, prompt: 'a wave', imageRefs: [], render: null, ...extra,
});
const inFlight = { jobId: 'job-1', status: 'running' };

describe('selectComponentsToRender', () => {
  it('skips components with a queued or running render when onlyMissing is set', () => {
    const components = [
      component('cmp-idle'),
      component('cmp-queued', { render: { jobId: 'job-2', status: 'queued' } }),
      component('cmp-running', { render: inFlight }),
    ];
    const ids = selectComponentsToRender(components, { onlyMissing: true }).map((c) => c.id);
    expect(ids).toEqual(['cmp-idle']);
  });

  it('still permits explicit re-renders of in-flight components when onlyMissing is false', () => {
    const components = [component('cmp-running', { render: inFlight })];
    expect(selectComponentsToRender(components, { onlyMissing: false, componentIds: ['cmp-running'] })).toHaveLength(1);
  });

  it('keeps a finished render out of onlyMissing only when it already has art', () => {
    const components = [
      component('cmp-done', { imageRefs: ['a.png'], render: { jobId: 'job-3', status: 'done' } }),
      component('cmp-failed', { render: { jobId: 'job-4', status: 'failed' } }),
    ];
    const ids = selectComponentsToRender(components, { onlyMissing: true }).map((c) => c.id);
    expect(ids).toEqual(['cmp-failed']);
  });
});
