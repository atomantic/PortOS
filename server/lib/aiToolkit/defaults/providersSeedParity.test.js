/**
 * Parity test for the two shipped provider seeds:
 *   data.reference/providers.json                        (PortOS's own install seed)
 *   server/lib/aiToolkit/defaults/providers.sample.json   (the toolkit's fallback seed)
 *
 * Both files describe the same providers, and `loadProviders()` falls
 * through to the toolkit sample when the install seed is absent — so a model
 * bump that updates one and not the other silently gives some fresh installs a
 * stale tier. That failure then compounds: the provider-bump migrations
 * (058/153/206) only rewrite a `models` list that matches the *prior seeded*
 * shape EXACTLY, so a stale-sample install is classified "customized" and
 * deliberately left alone — the very migration meant to repair it refuses to.
 *
 * Only the model-selection fields are compared. Everything else (timeouts,
 * `enabled`, env vars) legitimately differs: the toolkit sample is a generic
 * default, PortOS's seed is tuned for this install.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ANTIGRAVITY_CONFIGURED_DEFAULT } from '../internal/antigravity.js';
import { CODEX_SHIPPED_MODELS } from '../internal/codexShippedModels.js';
import {
  ANTIGRAVITY_MODEL_CATALOG, ANTIGRAVITY_MODEL_DEFAULTS, CODEX_MODEL_DEFAULTS,
} from '../internal/providerServiceState.js';

const REFERENCE_PATH = resolve(import.meta.dirname, '../../../../data.reference/providers.json');
const SAMPLE_PATH = resolve(import.meta.dirname, 'providers.sample.json');

const MODEL_FIELDS = ['models', 'defaultModel', 'lightModel', 'mediumModel', 'heavyModel', 'ultraModel'];

// `lmstudio` is the one documented divergence: PortOS's seed names a concrete
// local model it ships guidance for, while the toolkit sample ships an empty
// list because a generic install has no way to know what the user has pulled.
const EXEMPT_IDS = new Set(['lmstudio']);
const MODEL_PIN_FIELDS = MODEL_FIELDS.filter(field => field !== 'models');
const STATIC_CLI_PROVIDER_SENTINELS = new Map([
  // Codex's sentinel-only legacy records migrate to real defaults; its fresh
  // seeds intentionally point at selectable models instead.
  ['codex', null],
  ['codex-tui', null],
  ['antigravity-cli', ANTIGRAVITY_CONFIGURED_DEFAULT],
  ['antigravity-tui', ANTIGRAVITY_CONFIGURED_DEFAULT],
]);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const modelId = (model) => (typeof model === 'string' ? model : model?.id);

describe('provider seed parity — data.reference ↔ aiToolkit sample', () => {
  const reference = readJson(REFERENCE_PATH);
  const sample = readJson(SAMPLE_PATH);

  it('both seeds describe the same provider ids', () => {
    expect(Object.keys(sample.providers).sort()).toEqual(Object.keys(reference.providers).sort());
  });

  for (const id of Object.keys(reference.providers)) {
    if (EXEMPT_IDS.has(id)) continue;
    it(`${id} declares the same models and tier pointers in both seeds`, () => {
      for (const field of MODEL_FIELDS) {
        expect(
          sample.providers[id]?.[field],
          `${id}.${field} diverged — update data.reference/providers.json and providers.sample.json together`,
        ).toEqual(reference.providers[id]?.[field]);
      }
    });
  }

  it('ships unique model IDs with valid sentinels and pins', () => {
    for (const [seedName, seed] of [['reference', reference], ['sample', sample]]) {
      for (const [id, provider] of Object.entries(seed.providers)) {
        const modelIds = provider.models.map(modelId);
        expect(modelIds.every(Boolean), `${seedName}.${id}.models contains an invalid entry`).toBe(true);
        expect(new Set(modelIds).size, `${seedName}.${id}.models contains duplicate ids`).toBe(modelIds.length);
        for (const field of MODEL_PIN_FIELDS) {
          if (provider[field] != null) {
            expect(modelIds, `${seedName}.${id}.${field} is not in its catalog`).toContain(provider[field]);
          }
        }
      }
      for (const [id, sentinel] of STATIC_CLI_PROVIDER_SENTINELS) {
        const provider = seed.providers[id];
        expect(provider, `${seedName} is missing ${id}`).toBeDefined();
        expect(Array.isArray(provider.models), `${seedName}.${id}.models must be an array`).toBe(true);
        if (sentinel) {
          expect(provider.models, `${seedName}.${id} lost its configured-default sentinel`).toContain(sentinel);
        }
        const isCodex = id === 'codex' || id === 'codex-tui';
        const tierDefaults = isCodex ? CODEX_MODEL_DEFAULTS : ANTIGRAVITY_MODEL_DEFAULTS;
        const seedPins = Object.fromEntries(MODEL_PIN_FIELDS.map(field => [field, provider[field]]));
        expect(seedPins, `${seedName}.${id} diverged from migration tier defaults`).toEqual(tierDefaults);
        if (isCodex) {
          expect(provider.models, `${seedName}.${id} diverged from the catalog used during Codex refresh`).toEqual(CODEX_SHIPPED_MODELS);
          expect(provider.models, `${seedName}.${id} missing current GPT-6 Codex models`).toEqual(expect.arrayContaining([
            'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
          ]));
          expect(Object.values(seedPins), `${seedName}.${id} defaults to a model OpenAI retired from Codex`).not.toEqual(
            expect.arrayContaining(['gpt-5.6-terra']),
          );
          expect(Object.values(seedPins), `${seedName}.${id} defaults to a model OpenAI retired from Codex`).not.toEqual(
            expect.arrayContaining(['gpt-5.6-sol']),
          );
          expect(provider.models).not.toContain('gpt-5.3-codex-spark');
        }
        if (id === 'antigravity-cli' || id === 'antigravity-tui') {
          expect(provider.models, `${seedName}.${id} diverged from the Antigravity migration catalog`).toEqual(ANTIGRAVITY_MODEL_CATALOG);
          expect(provider.models, `${seedName}.${id} missing Gemini 4 Carbon / Neon / Helium / Orchestrator`).toEqual(expect.arrayContaining([
            'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
            'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
            'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low',
            'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
            'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator',
          ]));
          expect(provider.models.filter((id) => /argon|flash|gpt-oss|g1-pro/.test(id)), `${seedName}.${id} ships a model agy retired`).toEqual([]);
        }
      }
    }
  });
});
