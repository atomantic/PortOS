/**
 * Notes route schemas + safe-relative-path guard.
 */

import { z } from './schema/index.js';
import { isAbsolute } from 'node:path';

// Shared: safe relative path (no traversal, no absolute/drive/UNC forms).
// Rejects:
//   - any path segment equal to `..` or `.` (traversal) while still allowing
//     filenames like `notes..md` or `v1..v2.md`
//   - any segment that STARTS with `.` (dot-directories/dotfiles such as
//     `.ssh`, `.claude`, `.git`, `.obsidian` — vault notes never live there,
//     and every note operation resolves relative to a caller-chosen vault
//     root, so this is the only thing standing between a registered vault and
//     the host's dotfiles) (#9007)
//   - leading `/` (posix absolute)
//   - Windows drive letters (e.g. `C:\foo`) and UNC paths (e.g. `\\host\share`)
//   - backslashes anywhere (only forward slashes are valid separators)
//   - anything path.isAbsolute recognises on the current platform
const safeRelativePath = z.string().min(1).max(1000).refine(
  p => {
    if (p.startsWith('/')) return false;
    if (p.includes('\\')) return false; // blocks UNC and Windows separators
    if (/^[A-Za-z]:/.test(p)) return false; // blocks drive-letter prefixes
    if (isAbsolute(p)) return false;
    const segments = p.split('/');
    // `.startsWith('.')` alone already covers `.` and `..` traversal segments.
    if (segments.some(seg => seg.startsWith('.'))) return false;
    return true;
  },
  { message: 'Path must be relative, forward-slash separated, and cannot contain .. or dot-prefixed segments' }
);

export const vaultInputSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  path: z.string().min(1).max(1000)
});

export const notePathSchema = z.object({
  path: safeRelativePath
});

export const noteReadQuerySchema = notePathSchema.extend({
  backlinks: z.enum(['true', 'false']).optional()
});

export const createNoteSchema = z.object({
  path: safeRelativePath,
  content: z.string().max(500000).optional().default('')
});

export const updateNoteSchema = z.object({
  content: z.string().max(500000),
  // Deliberate user override for a false-positive iCloud dataless screen (#3717):
  // bypass the screen and issue the write. Defaults off so every ordinary save —
  // and every background mirror — keeps the refuse-to-block guard.
  force: z.boolean().optional().default(false),
  // `contentHash` of the note as it was opened: the save answers 409 when the file holds something else by now.
  ifMatch: z.string().max(64).optional()
});

export const searchQuerySchema = z.object({
  q: z.string().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50)
});

export const scanQuerySchema = z.object({
  folder: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(500),
  offset: z.coerce.number().int().min(0).optional().default(0)
});

export const noteTagsQuerySchema = z.object({
  tag: z.string().min(1).max(500).optional()
});
