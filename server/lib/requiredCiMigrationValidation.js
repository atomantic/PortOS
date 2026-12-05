/** Strict inputs for proposing and approving a GitHub required check migration. */
import { z } from './schema/index.js';

const checkName = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/);
export const proposeRequiredCiMigrationSchema = z.object({
  appId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  pullNumber: z.number().int().positive(),
  head: z.string().regex(/^[a-f0-9]{40}$/),
  rulesetId: z.number().int().positive(),
  remove: checkName,
  add: z.array(checkName).min(1).max(10),
}).strict().refine(({ remove, add }) => !add.includes(remove) && new Set(add).size === add.length,
  'Replacement check names must be distinct and different from the old check');

export const applyRequiredCiMigrationSchema = z.object({
  notificationId: z.string().uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  password: z.string().min(1).max(1024),
}).strict();
