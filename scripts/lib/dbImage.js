/**
 * Resolve the pgvector image used by CI and restore tests from docker-compose.yml.
 *
 * Dependabot refreshes the digest in compose. CI calls this module as a CLI, and
 * dbImageDigestPin.test.js prevents a second tracked copy of the digest.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPinnedDbImage, readPinnedDbMajor } from './dbImageParser.js';
import { isDirectlyInvoked } from './directInvocation.js';

export { readPinnedDbImage, readPinnedDbMajor };

const COMPOSE_PATH = join(import.meta.dirname, '..', '..', 'docker-compose.yml');
const COMPOSE_TEXT = readFileSync(COMPOSE_PATH, 'utf8');

export const PINNED_DB_IMAGE = readPinnedDbImage(COMPOSE_TEXT);
export const PINNED_DB_MAJOR = readPinnedDbMajor(COMPOSE_TEXT);

if (isDirectlyInvoked(import.meta.url)) {
  console.log(process.argv.includes('--major') ? PINNED_DB_MAJOR : PINNED_DB_IMAGE);
}
