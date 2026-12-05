import { describe, expect, it } from 'vitest';
import { createSoftwareJobLog, softwareJobLog } from './softwareJobLog.js';

describe('softwareJobLog', () => {
  it('keeps the newest lines and the job identity for a status read', () => {
    const log = createSoftwareJobLog({ capacity: 2 });
    expect(log.active()).toBeNull();
    const started = log.start({ id: 'ytdlp-update', kind: 'update', current: 'update', names: ['yt-dlp'] });
    expect(started).toMatchObject({ id: 'ytdlp-update', kind: 'update', current: 'update', names: ['yt-dlp'], lines: [] });
    log.note('  first  ');
    log.note('first');
    log.note('');
    log.note('second');
    log.note('third');
    log.patch({ current: 'pouring' });
    expect(log.active()).toMatchObject({
      id: 'ytdlp-update', kind: 'update', current: 'pouring', names: ['yt-dlp'], lines: ['second', 'third'],
    });
    expect(log.active().startedAt).toEqual(expect.any(String));
    log.finish();
    expect(log.active()).toBeNull();
  });

  it('reuses one log per job name', () => {
    const log = softwareJobLog('software-job-log-test');
    log.reset();
    expect(softwareJobLog('software-job-log-test')).toBe(log);
    log.start({ id: 'job', kind: 'install' });
    expect(softwareJobLog('software-job-log-test').active().id).toBe('job');
    log.reset();
  });
});
