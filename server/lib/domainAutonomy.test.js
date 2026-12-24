import { describe, it, expect } from 'vitest';
import {
  AUTONOMY_DOMAINS,
  DOMAIN_IDS,
  normalizeDomainAutonomy,
  getDomainMode,
  CREATIVE_DOMAIN,
  CREATIVE_DOMAIN_ID,
  getCreativeAutonomyMode
} from './domainAutonomy.js';

describe('domainAutonomy constants', () => {
  it('lists the four domains with unique ids', () => {
    expect(DOMAIN_IDS).toEqual(['brain', 'cos', 'messages']);
    expect(new Set(DOMAIN_IDS).size).toBe(DOMAIN_IDS.length);
    for (const d of AUTONOMY_DOMAINS) {
      expect(d.id).toBeTruthy();
      expect(d.label).toBeTruthy();
      expect(d.description).toBeTruthy();
    }
  });
});

describe('normalizeDomainAutonomy', () => {
  it('fills every domain with execute when given an empty/garbage value', () => {
    for (const raw of [undefined, null, {}, [], 'nope', 42]) {
      const result = normalizeDomainAutonomy(raw);
      expect(Object.keys(result).sort()).toEqual([...DOMAIN_IDS].sort());
      for (const id of DOMAIN_IDS) expect(result[id]).toBe('execute');
    }
  });

  it('keeps valid modes and drops unknown keys', () => {
    const result = normalizeDomainAutonomy({ brain: 'off', messages: 'dry-run', memory: 'off', bogus: 'execute' });
    expect(result.brain).toBe('off');
    expect(result.messages).toBe('dry-run');
    expect(result.cos).toBe('execute'); // unspecified → default
    expect(result.memory).toBeUndefined(); // retired with the transcript scan
    expect(result.bogus).toBeUndefined();
  });

  it('coerces invalid mode values to execute', () => {
    const result = normalizeDomainAutonomy({ brain: 'sometimes', cos: '' });
    expect(result.brain).toBe('execute');
    expect(result.cos).toBe('execute');
  });
});

describe('getDomainMode', () => {
  it('resolves execute for absent config / domainAutonomy', () => {
    expect(getDomainMode(undefined, 'brain')).toBe('execute');
    expect(getDomainMode(null, 'brain')).toBe('execute');
    expect(getDomainMode({}, 'brain')).toBe('execute');
    expect(getDomainMode({ domainAutonomy: {} }, 'brain')).toBe('execute');
  });

  it('reads a stored valid mode', () => {
    const config = { domainAutonomy: { brain: 'off', messages: 'dry-run' } };
    expect(getDomainMode(config, 'brain')).toBe('off');
    expect(getDomainMode(config, 'messages')).toBe('dry-run');
    expect(getDomainMode(config, 'cos')).toBe('execute');
  });

  it('falls back to execute for an invalid stored value', () => {
    expect(getDomainMode({ domainAutonomy: { brain: 'haywire' } }, 'brain')).toBe('execute');
  });
});

describe('creative domain (#2183)', () => {
  it('is kept out of the four normalized core domains', () => {
    expect(DOMAIN_IDS).not.toContain(CREATIVE_DOMAIN_ID);
    expect(CREATIVE_DOMAIN.id).toBe('creative');
    expect(CREATIVE_DOMAIN.label).toBeTruthy();
    expect(CREATIVE_DOMAIN.description).toBeTruthy();
  });

  it('mirrors the cos mode when no explicit creative value is stored', () => {
    expect(getCreativeAutonomyMode(undefined)).toBe('execute'); // cos default
    expect(getCreativeAutonomyMode({ domainAutonomy: { cos: 'off' } })).toBe('off');
    expect(getCreativeAutonomyMode({ domainAutonomy: { cos: 'dry-run' } })).toBe('dry-run');
  });

  it('lets an explicit valid creative value override the cos mirror', () => {
    expect(getCreativeAutonomyMode({ domainAutonomy: { cos: 'off', creative: 'execute' } })).toBe('execute');
    expect(getCreativeAutonomyMode({ domainAutonomy: { cos: 'execute', creative: 'off' } })).toBe('off');
  });

  it('falls back to the cos mirror for an invalid creative value', () => {
    expect(getCreativeAutonomyMode({ domainAutonomy: { cos: 'off', creative: 'haywire' } })).toBe('off');
  });

  it('preserves a valid explicit creative override in normalizeDomainAutonomy while omitting absent/null/invalid', () => {
    for (const mode of ['off', 'dry-run', 'execute']) {
      const normalized = normalizeDomainAutonomy({ brain: 'off', cos: 'execute', creative: mode });
      expect(normalized.creative).toBe(mode);
      expect(normalized.brain).toBe('off');
    }

    for (const emptyOrInvalid of [undefined, null, '', 'haywire']) {
      const normalized = normalizeDomainAutonomy({ cos: 'off', creative: emptyOrInvalid });
      expect('creative' in normalized).toBe(false);
      expect(getCreativeAutonomyMode({ domainAutonomy: normalized })).toBe('off');
    }
  });
});
