/**
 * Pure parser for the pinned pgvector/pgvector image reference in docker-compose.yml.
 *
 * Kept free of filesystem reads and top-level validation so callers such as the
 * test memo analyzer can parse compose text without eagerly reading the checkout's
 * docker-compose.yml at import time.
 */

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
