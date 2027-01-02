/**
 * Who holds a catalog id without a link row: storyboard panels, Creative
 * Commission briefs and World Builder concepts. Read on demand, never written,
 * so a panel or brief edit needs no link cleanup or sync of its own.
 */

import { query } from '../../lib/db.js';
import { MEMBERS_CTE, storyboardPanelMembersSql } from './shared.js';

const MEMBER_IDS = 'ARRAY(SELECT DISTINCT member_id FROM members)';
const jsonList = (expr) => `jsonb_array_elements(CASE WHEN jsonb_typeof(${expr}) = 'array' THEN ${expr} ELSE '[]'::jsonb END)`;

// One statement per table. Each yields (requested_id, ref_id, ref_name, role).
const HOLDERS = Object.freeze([
  Object.freeze({
    refKind: 'storyboard',
    sql: `SELECT DISTINCT m.requested_id, s.id AS ref_id, s.name AS ref_name, 'panel' AS role
      FROM (${storyboardPanelMembersSql({ memberIdsSql: MEMBER_IDS })}) pm
      JOIN members m ON m.member_id = pm.cid
      JOIN storyboards s ON s.id = pm.board_id`,
  }),
  Object.freeze({
    refKind: 'creative-commission',
    sql: `SELECT DISTINCT m.requested_id, c.id AS ref_id, c.name AS ref_name, held.role
      FROM creative_commissions c
      CROSS JOIN LATERAL (
        SELECT seed #>> '{}' AS id, 'seed' AS role FROM ${jsonList("c.data#>'{brief,seedRefs}'")} seed
        UNION ALL
        SELECT subject->>'ingredientId', 'subject' FROM ${jsonList("c.data#>'{brief,production,subjects}'")} subject
      ) held
      JOIN members m ON m.member_id = held.id
      WHERE c.deleted = false`,
  }),
  Object.freeze({
    refKind: 'world-project',
    sql: `SELECT DISTINCT m.requested_id, w.id AS ref_id, w.name AS ref_name, 'concept' AS role
      FROM world_projects w
      CROSS JOIN LATERAL ${jsonList("w.data->'concepts'")} concept
      JOIN members m ON m.member_id = concept->>'catalogId'
      WHERE w.deleted = false`,
  }),
]);

/**
 * The live records holding each of `ids`, merged-away ids included, in one
 * query per holder table whatever the page size.
 * Returns `Map<id, [{ refKind, refId, refName, role }]>` with every id present.
 */
export async function listStoredIdUsages(ids) {
  const requested = [...new Set(ids)];
  const usages = new Map(requested.map((id) => [id, []]));
  if (!requested.length) return usages;
  const results = await Promise.all(HOLDERS.map(({ sql }) => query(
    `${MEMBERS_CTE}
    ${sql}
    ORDER BY ref_name, ref_id, role`,
    [requested],
  )));
  results.forEach(({ rows }, index) => {
    for (const row of rows) {
      usages.get(row.requested_id)?.push({
        refKind: HOLDERS[index].refKind, refId: row.ref_id, refName: row.ref_name || row.ref_id, role: row.role,
      });
    }
  });
  return usages;
}
