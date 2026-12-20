import { describe, it, expect } from 'vitest';
import { retryMediaJob } from './retryMediaJob.js';

describe('retryMediaJob after a refused Grok render', () => {
  it('does not silently re-queue a job this Grok build refuses before submitting', async () => {
    const job = { id: 'job-grok-1', kind: 'video', status: 'failed', errorCode: 'GROK_MEDIA_OUTPUT_UNAVAILABLE', params: { mode: 'grok', prompt: 'x' } };
    await expect(retryMediaJob(job, {}, { operatorHostControl: false }))
      .rejects.toMatchObject({ status: 409, code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE' });
  });
});
