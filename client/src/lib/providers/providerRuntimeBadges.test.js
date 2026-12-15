// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { LOCAL_RUNTIME_LABELS } from '../../../../server/lib/modelPinMembership.js';
import { RUNTIME_BADGE_META, runtimeBadgeMeta } from './providerRuntimeBadges.js';

describe('runtime badges', () => {
  // The client half of `server/test/guards/modules/localRuntimeRegistryParity.test.js`.
  it('covers every local runtime except the two model-catalog backends', () => {
    const expected = Object.keys(LOCAL_RUNTIME_LABELS).filter((kind) => !['ollama', 'lmstudio'].includes(kind));
    expect(Object.keys(RUNTIME_BADGE_META).sort()).toEqual(expected.sort());
  });

  it('badges an oMLX-backed provider', () => {
    expect(runtimeBadgeMeta({ omlxBacked: true })).toMatchObject({ label: 'OMLX', description: expect.any(String) });
  });
});
