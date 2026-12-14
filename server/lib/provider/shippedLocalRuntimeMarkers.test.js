import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SEEDS = {
  'data.reference/providers.json': '../../../data.reference/providers.json',
  'providers.sample.json': '../aiToolkit/defaults/providers.sample.json',
};

// Shipped local-runtime API presets (by id; ollama is id/endpoint-detected, so it is exempt) and the persisted marker each must carry; without it
// generation options, reasoning effort and the Generation tab silently treat them as hosted APIs.
const EXPECTED_MARKERS = {
  lmstudio: 'lmstudioBacked',
  mtplx: 'mtplxBacked',
  'llama-server': 'llamaBacked',
  mkserve: 'mkserveBacked',
  splash: 'splashBacked',
  slotstream: 'slotstreamBacked',
};

describe.each(Object.entries(SEEDS))('%s local-runtime API presets', (_label, rel) => {
  const providers = JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')).providers;

  it.each(Object.entries(EXPECTED_MARKERS))('%s declares %s', (id, marker) => {
    if (!providers[id]) return;
    expect(providers[id].type).toBe('api');
    expect(providers[id][marker]).toBe(true);
  });
});
