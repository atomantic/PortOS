import { describe, expect, it } from 'vitest';
import { SYNC_RESULT_REASON, syncHttpResultReason, syncResultReasonLabel } from './peerSyncResultReasons.js';

describe('peer sync result reason labels', () => {
  it.each(Object.values(SYNC_RESULT_REASON))('has a distinct label for %s', (reason) => {
    const label = syncResultReasonLabel(reason);
    expect(label.trim()).not.toBe('');
    expect(label).not.toBe(reason);
    expect(label).not.toBe(syncResultReasonLabel('unknown-future-reason'));
  });

  it('renders HTTP status codes as readable reasons', () => {
    expect(syncResultReasonLabel(syncHttpResultReason(503))).toBe('the peer returned HTTP 503');
  });
});
