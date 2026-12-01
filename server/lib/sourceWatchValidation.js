/** Validate saved-source watch identities and the settings shared by saves and previews. */

import { z } from './schema/index.js';

export const sourceWatchParams = z.strictObject({
  sourceType: z.enum(['link', 'feed']),
  sourceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});

export const sourceWatchQuery = sourceWatchParams.pick({ sourceType: true });

const keywords = z.array(z.string().trim().min(1).max(100)).max(20).default([]);
export const sourceWatchSettings = z.strictObject({
  enabled: z.boolean().default(true),
  paused: z.boolean().default(false),
  intervalMinutes: z.number().int().min(15).max(10080).default(60),
  mode: z.enum(['page_text', 'feed_items']),
  includeKeywords: keywords,
  excludeKeywords: keywords,
  notifyOnBaseline: z.boolean().default(false),
});
