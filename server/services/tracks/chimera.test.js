import { it, expect, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from '../../lib/childProcess.js';
import { renderChimera } from './chimera.js';

vi.mock('../../lib/childProcess.js', () => ({ execFile: vi.fn() }));

const phrase = { body: 'male', lyrics: 'Sea glass', melody: '60@.5 0@1 57', bpm: 92, vibrato: 6 };

it('shares renders, passes the lyric as data, cleans temporary scores and caches only successes', async () => {
  execFile.mockImplementationOnce((_bin, args, _opts, done) => {
    writeFile(args[3], 'voice').then(() => done(null), done);
  });
  const audio = await Promise.all([renderChimera(phrase), renderChimera(phrase)]);
  expect(audio.map(String)).toEqual(['voice', 'voice']);
  expect(String(await renderChimera(phrase))).toBe('voice');
  expect(execFile).toHaveBeenCalledTimes(1);
  const [, args] = execFile.mock.calls[0];
  expect(args).toEqual(['render', 'notes', expect.any(String), expect.any(String), 'male']);
  await expect(readFile(args[2])).rejects.toMatchObject({ code: 'ENOENT' });
  const edited = { ...phrase, lyrics: 'Sea' };
  for (let i = 0; i < 2; i += 1) {
    execFile.mockImplementationOnce((_bin, _args, _opts, done) => {
      done(Object.assign(new Error('failed'), { stderr: '1 syllables for 2 notes: private' }));
    });
    await expect(renderChimera(edited)).rejects.toThrow('Chimera counted 1 syllables for 2 notes. Use one note per syllable.');
  }
});
