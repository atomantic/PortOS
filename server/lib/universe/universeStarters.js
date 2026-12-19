/**
 *  Current shipped starters. Only text fields are eligible for restoration.
 *
 * Latest shipped universe starter text patches for explicit restoration.
 */
import { REALITY_STARTER_V2 } from '../realityStarterV2.js';

export const REALITY_STARTER_ID = 'universe-reality';
export const STARTER_UNIVERSE_IDS = Object.freeze([REALITY_STARTER_ID]);
export function universeStarterPatch(id) {
  return id === REALITY_STARTER_ID ? structuredClone(REALITY_STARTER_V2) : null;
}
