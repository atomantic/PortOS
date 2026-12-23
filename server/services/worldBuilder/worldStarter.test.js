import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { starterFiles, starterSourcePath } from '../film/sources.js';
import { SHIPPED_STARTER_HASHES } from './worldStarter.js';

// A starter file missing from the table makes every untouched scene film read as edited, which stops Assemble.
it.each(await starterFiles('world'))('lists the current %s last among its shipped hashes', async (path) => {
  const hash = createHash('sha256').update(await readFile(starterSourcePath(path, 'world'), 'utf8')).digest('hex');
  const listed = SHIPPED_STARTER_HASHES[path] ?? [];
  expect(listed.at(-1), `${path} changed: append '${hash}' to its list in SHIPPED_STARTER_HASHES (worldStarter.js) and keep the older hashes`).toBe(hash);
  expect(new Set(listed).size, `${path} lists a hash twice`).toBe(listed.length);
});
