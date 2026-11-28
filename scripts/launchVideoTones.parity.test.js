import { expect, it } from 'vitest';
import { LAUNCH_VIDEO_TONE_OPTIONS } from '../client/src/components/apps/launchVideoTones.js';
import { DEFAULT_LAUNCH_VIDEO_TONE, LAUNCH_VIDEO_TONES } from '../server/lib/launchVideoTones.js';

it('keeps launch-video picker ids, labels and descriptions aligned with the server catalog', () => {
  expect(LAUNCH_VIDEO_TONE_OPTIONS).toEqual(
    [DEFAULT_LAUNCH_VIDEO_TONE, ...LAUNCH_VIDEO_TONES].map(({ id, label, description }) => ({ id, label, description })),
  );
});
