import { expect, it } from 'vitest';
import { evaluateMindMediaDraft } from './mindMediaDrafts.js';
import { quietImageHold } from './persistentMindQuietImage.js';

const input = { standalone: true, quietWakeImage: true, kind: 'image', backend: 'local' };
it('only grants the opted-in local still and does not open ordinary standalone rendering', () => {
  expect(evaluateMindMediaDraft({}, input)).toMatch(/enabled local-only/);
  const policy = { quietWakeImage: true };
  expect(evaluateMindMediaDraft(policy, input)).toBeNull();
  expect(evaluateMindMediaDraft(policy, { ...input, quietWakeImage: false })).toMatch(/Standalone/);
  expect(evaluateMindMediaDraft(policy, { ...input, kind: 'video' })).toMatch(/local-only/);
  expect(evaluateMindMediaDraft(policy, { ...input, backend: 'fal' })).toMatch(/local-only/);
  expect(evaluateMindMediaDraft({ ...policy, image: { local: 'off' } }, input)).toMatch(/off/);
});

it('defers a quiet-wake image behind existing local work, unreviewed work, or a recent attempt', () => {
  const now = Date.parse('2026-12-21T05:00:00Z');
  const env = { capacity: { lanes: { gpu: { running: 0, queued: 0 } } }, jobs: [], notifications: [], now };
  expect(quietImageHold(env)).toBeNull();
  expect(quietImageHold({ ...env, capacity: { lanes: { gpu: { running: 1, queued: 0 } } } })).toBe('local-media-busy');
  expect(quietImageHold({ ...env, notifications: [{ actionCompleted: false }] })).toBe('mind-research-awaiting-review');
  expect(quietImageHold({ ...env, notifications: [{ actionCompleted: true }] })).toBeNull();
  expect(quietImageHold({ ...env, jobs: [{ queuedAt: '2026-12-20T22:00:00Z', params: { mindMediaOrigin: { quietWakeImage: true } } }] })).toBe('quiet-image-made-recently');
});
