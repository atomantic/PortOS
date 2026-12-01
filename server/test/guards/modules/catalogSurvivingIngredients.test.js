import { join } from 'node:path';
import { expect, it } from 'vitest';
import { collectServerSources, SERVER_DIR } from '../../../lib/testHelper.js';
import { readText } from '../../../../scripts/lib/guardCorpus.js';

// Match self-comparisons with or without a table qualifier, in either order.
// Foreign ID lookups such as canonical(r.ingredient_id) are a separate shape.
const ID = String.raw`\b((?:\w+\s*\.\s*)?)id\b`;
const CALL = String.raw`\bcatalog_canonical_ingredient_id\s*\(`;
const EQ = String.raw`(?<![!<>])=\s*`;
const SELF_CHECK = new RegExp(
  String.raw`${ID}\s*${EQ}${CALL}\s*\1id\s*\)|${CALL}\s*${ID}\s*\)\s*${EQ}\2id\b`,
  'i',
);

it('uses the set-based surviving ingredient predicate for catalog self-checks', () => {
  const files = collectServerSources(join(SERVER_DIR, 'services'));
  const offenders = files.filter(file => SELF_CHECK.test(readText(join(SERVER_DIR, file))));
  expect(offenders).toEqual([]);
});
