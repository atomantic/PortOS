import { join } from 'node:path';
import { expect, it } from 'vitest';
import { REPO_ROOT, readText, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

it('uses calendarDateSchema for YYYY-MM-DD request fields', () => {
  const files = trackedFiles(REPO_ROOT, ['server/lib/**', 'server/routes/**'])
    .filter((file) => file.endsWith('.js') && !file.endsWith('.test.js') && file !== 'server/lib/sharedSchemas.js');
  const bareDateCheck = /\.regex\s*\(\s*\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\//;
  expect(files.filter((file) => bareDateCheck.test(readText(join(REPO_ROOT, file))))).toEqual([]);
});
