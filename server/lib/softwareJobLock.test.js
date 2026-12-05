import { expect, it } from 'vitest';
import { listActiveRenders } from '../services/renderActivity.js';
import { acquireSoftwareJob } from './softwareJobLock.js';

it('tracks independent jobs and reports the owner of a shared Homebrew lane', () => {
  const brew = acquireSoftwareJob('homebrew', { label: 'A Homebrew upgrade', usesHomebrew: true });
  const blender = acquireSoftwareJob('blender', { label: 'A Blender install' });
  try {
    expect(listActiveRenders()).toHaveLength(2);
    expect(listActiveRenders({ ignoreRender: { kind: 'software', key: 'blender' } })).toEqual([
      expect.objectContaining({ kind: 'software', noun: 'software job', to: '/settings/software' }),
    ]);
    expect(() => acquireSoftwareJob('yt-dlp', { label: 'A yt-dlp install', usesHomebrew: true })).toThrow(expect.objectContaining({
      status: 409, code: 'SOFTWARE_JOB_BUSY', context: { job: { id: 'homebrew', label: 'A Homebrew upgrade', startedAt: expect.any(String) } },
    }));
  } finally {
    brew.release();
    blender.release();
  }
  const replacement = acquireSoftwareJob('homebrew', { label: 'A Homebrew repair', usesHomebrew: true });
  try {
    brew.release();
    expect(listActiveRenders()).toHaveLength(1);
  } finally {
    replacement.release();
  }
  expect(listActiveRenders()).toEqual([]);
});
