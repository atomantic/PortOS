/**
 * Resolve the pgvector image used by CI and restore tests from docker-compose.yml.
 *
 * Dependabot refreshes the digest in compose. CI calls this module as a CLI, and
 * dbImageDigestPin.test.js prevents a second tracked copy of the digest.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { isDirectlyInvoked } from './directInvocation.js';

const COMPOSE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docker-compose.yml');
const COMPOSE_TEXT = readFileSync(COMPOSE_PATH, 'utf8');

const DB_IMAGE_LINE = /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m;

export const readPinnedDbImage = (composeText) => {
  const ref = composeText.match(DB_IMAGE_LINE)?.[1];
  if (!ref) throw new Error('docker-compose.yml has no pgvector/pgvector image line');
  return ref;
};

export const readPinnedDbMajor = (composeText) => {
  const image = readPinnedDbImage(composeText);
  // DB tooling must follow the service image. Changing the pinned major still
  // requires the dump/restore migration documented in docs/STORAGE.md.
  const major = image.match(/:pg(\d+)(?:[-@]|$)/)?.[1];
  if (!major) throw new Error(`Could not determine PostgreSQL major from image ${image}`);
  return Number(major);
};

export const PINNED_DB_IMAGE = readPinnedDbImage(COMPOSE_TEXT);
export const PINNED_DB_MAJOR = readPinnedDbMajor(COMPOSE_TEXT);

if (isDirectlyInvoked(import.meta.url)) {
  console.log(process.argv.includes('--major') ? PINNED_DB_MAJOR : PINNED_DB_IMAGE);
}
