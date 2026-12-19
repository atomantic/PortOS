import { describe, it, expect } from 'vitest';
import { isValidVideoHistoryId, historyRecordIdSchema } from './video/videoHistoryReadValidation.js';
import { historyIdSchema, stitchBodySchema } from './video/videoGenValidation.js';
import { promptFromMediaSchema } from './mediaJobsValidation.js';

const UUID = '123e4567-e89b-42d3-a456-426614174000';
const valid = [UUID, `greybox-${UUID}`, `${UUID}-16x9`, `${UUID}-first-frame`, 'upload-0a1b2c3d'];
const invalid = ['..', 'a/../b', '.hidden', 'trailing.', 'a..b', 'a/b', '', 'x'.repeat(201)];

describe('video history id contract', () => {
  it.each(valid)('accepts %s at every gate', (id) => {
    expect(isValidVideoHistoryId(id)).toBe(true);
    expect(historyRecordIdSchema.safeParse(id).success).toBe(true);
    expect(historyIdSchema.safeParse(id).success).toBe(true);
    expect(stitchBodySchema.safeParse({ videoIds: [id, UUID] }).success).toBe(true);
  });
  it.each(invalid)('rejects %j at every gate', (id) => {
    expect(isValidVideoHistoryId(id)).toBe(false);
    expect(historyRecordIdSchema.safeParse(id).success).toBe(false);
    expect(historyIdSchema.safeParse(id).success).toBe(false);
    expect(stitchBodySchema.safeParse({ videoIds: [id, UUID] }).success).toBe(false);
  });
  it('accepts server-minted ids in media prompt jobs', () => {
    const base = { sourceKind: 'video', targets: ['image'], providerId: 'p' };
    expect(promptFromMediaSchema.safeParse({ ...base, videoId: `greybox-${UUID}` }).success).toBe(true);
    expect(promptFromMediaSchema.safeParse({ ...base, videoId: '..' }).success).toBe(false);
  });
  it('rejects non-strings', () => { expect(isValidVideoHistoryId(null)).toBe(false); });
});
