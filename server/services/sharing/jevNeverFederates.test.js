/**
 * Guard: trained jev heads, their corpora and their cached embeddings must
 * NEVER federate (#7689).
 *
 * `data/jev/` is a DERIVED RECORD OF PRIVATE DATA. A corpus is this install's
 * merged pull requests and closed issues rendered as premises; a trained head
 * is a few thousand floats fit on exactly that, plus the operator's own
 * judgement calls about which of them were worth shipping. The machine-local
 * ADR (`docs/decisions/2026-08-08-privacy-records-machine-local.md`) covers the
 * path, and the issue that introduced heads names pooling corpora across peers
 * as refused rather than unimplemented.
 *
 * Blunt on purpose, the same way `privacyNeverFederates.test.js` and
 * `beeperNeverFederates.test.js` are: it matches `jev` and `head` broadly
 * across each federation surface, so a future `jevHead`, `jevCorpus` or
 * `trainedHead` kind trips it whatever it ends up being called.
 *
 * The Laya-MLX worker and the per-engine agreement counters (#21694) are under
 * the same rule: `data/local-llm/jev-shadow.json` counts this install's own
 * decisions, and the engine pin is a machine-local setting. So `laya` and
 * `decision classifier|engine` names trip it too, as does a federated
 * `data/local-llm/` or `data/python/` directory.
 *
 * Embedding heads (#21702) are under it too: a head is fit on this install's own
 * premises and lives under `data/jev/embedding-heads/`, so `embedding head` names
 * trip it.
 *
 * Collected decision examples (#21742) are under it too: each row is a premise
 * from this install's own traffic with its label, kept under
 * `data/jev/decision-corpora/`, so `decision example` and `decision corpus`
 * names trip it, and the directory is out of backups.
 *
 * The shadow abuse-guard candidate (#21704) is under it as well. Its counters,
 * `data/local-llm/abuse-guard-shadow.json`, count how this install's own
 * untrusted content was screened, per ingress channel; its runtime and weights
 * live under `data/python/`. So `abuse guard`, `guard candidate|shadow`,
 * `prompt guard` and `injection guard` names trip it.
 *
 * Every filter is paired with a floor on the list it filters. A federation
 * surface that collapsed to `[]` — a renamed export, a registry read too early
 * — would satisfy a bare `.filter(...).toEqual([])` while guarding nothing.
 */

import { describe, it, expect } from 'vitest';
import { basename } from 'path';
import { PEER_SUBSCRIBABLE_KINDS } from './peerSyncShared.js';
import { NON_RECORD_SCHEMA_CATEGORIES, PORTOS_SCHEMA_VERSIONS } from '../../lib/schemaVersions.js';

// `jev` alone would miss a kind called `trainedHead`; `head` alone would fire
// on an unrelated `headshot`. Both, anchored on a word-ish boundary.
const JEV_TERMS = /jev|laya|decision_?(?:classifier|engine|examples?|corp(?:us|ora))|trained_?head|head_?weights|embedding_?heads?\b|scope_?adherence|(?:abuse|prompt|injection)[_-]?guard|guard[_-]?(?:candidate|shadow|agreement)/i;
const mentionsJev = (value) => JEV_TERMS.test(String(value));

/**
 * A media-library walk entry that would carry `data/jev/` to a peer.
 *
 * Matched on the BASENAME only, for the reason the Beeper guard states: entries
 * are always `<installRoot>/data/<kind>`, so matching any path segment would
 * also fire on an ancestor directory that merely happens to be called `jev`.
 */
const namesJevMedia = ({ kind, dir }) => mentionsJev(kind) || /^(?:jev|laya|local-llm|python)/i.test(basename(String(dir)));

describe('trained jev heads and their corpora never federate (#7689)', () => {
  it('exposes no jev kind to peer-sync subscriptions', () => {
    expect(PEER_SUBSCRIBABLE_KINDS.length).toBeGreaterThan(10);
    expect(PEER_SUBSCRIBABLE_KINDS.filter(mentionsJev)).toEqual([]);
  });

  it('declares no jev wire-schema category', () => {
    expect(Object.keys(PORTOS_SCHEMA_VERSIONS).length).toBeGreaterThan(15);
    expect([...NON_RECORD_SCHEMA_CATEGORIES].length).toBeGreaterThan(1);
    expect(Object.keys(PORTOS_SCHEMA_VERSIONS).filter(mentionsJev)).toEqual([]);
    expect([...NON_RECORD_SCHEMA_CATEGORIES].filter(mentionsJev)).toEqual([]);
  });

  // Explicit timeout: the lazy import resolves the whole dataSync service graph
  // inside the test body (see privacyNeverFederates.test.js for why that cost
  // is paid here rather than at module load).
  it('declares no jev dataSync snapshot category', async () => {
    const { getSupportedCategories } = await import('../dataSync.js');
    expect(getSupportedCategories().length).toBeGreaterThan(5);
    expect(getSupportedCategories().filter(mentionsJev)).toEqual([]);
  }, 30000);

  // The media-library manifest is the OTHER way `data/` bytes reach a peer: it
  // walks whole directories rather than record kinds, so no schema-version or
  // subscription guard above covers it.
  //
  // Imported INSIDE the body, like the dataSync check above: `peerMediaLibrarySync.js`
  // drags ~400 modules, and this file would otherwise cost the whole server
  // suite's import budget that much for one assertion (`lib/importScoping.test.js`).
  // `beeperNeverFederates.test.js` pays it statically because Beeper attachments
  // really are a media-shaped directory; `data/jev/` is a weights cache that
  // could never be one, so the edge is not worth the budget.
  it('carries no jev directory into the media-library federation walk', async () => {
    const { mediaLibraryDirs } = await import('./peerMediaLibrarySync.js');
    const dirs = mediaLibraryDirs();
    // Pin every intended public library kind as well as excluding private stores.
    expect(dirs.map(({ kind }) => kind)).toEqual(['image', 'video', 'audio', 'music', 'model']);
    expect(dirs.filter(namesJevMedia)).toEqual([]);
  }, 30000);

  // The BACKUP tier, which is the other decision `data/jev/` needed making
  // explicitly. Corpora and cached embeddings are regenerable bulk and are
  // excluded; a trained head is NOT regenerable once its corpus is stale, so it
  // must NOT be. Every pattern is anchored with a leading `/` — an unanchored
  // rsync filter matches at any depth and silently drops unrelated user data,
  // which is a data-loss bug (AGENTS.md, "Backup excludes").
  it('excludes jev corpora and embeddings from backups, and retains trained heads', async () => {
    const { DEFAULT_EXCLUDES } = await import('../backup.js');
    const jevEntries = DEFAULT_EXCLUDES.filter((entry) => /^\/jev\//.test(entry.path));
    expect(jevEntries.map((entry) => entry.path).sort()).toEqual(['/jev/corpora/', '/jev/decision-corpora/', '/jev/embeddings/']);
    expect(jevEntries.every((entry) => entry.path.startsWith('/'))).toBe(true);
    // The retention half, stated as an assertion rather than an absence: no
    // exclude may match the heads directory.
    expect(DEFAULT_EXCLUDES.filter((entry) => entry.path.includes('/jev/heads'))).toEqual([]);
  }, 30000);

  // The examples collected from comparisons are copies of text the source stores keep, refilled by traffic: under
  // `data/jev/`, which every walk above refuses, and out of backups, while the heads trained from them stay in.
  it('keeps collected decision examples under data/jev/ and out of backups', async () => {
    const [{ PATHS }, { decisionCorporaDir, decisionCorpusDir }, { DEFAULT_EXCLUDES }] = await Promise.all([
      import('../../lib/fileUtils.js'), import('../../lib/jevPaths.js'), import('../backup.js'),
    ]);
    const relative = (path) => path.slice(PATHS.data.length).replaceAll('\\', '/');
    expect(relative(decisionCorporaDir())).toBe('/jev/decision-corpora');
    expect(relative(decisionCorpusDir('brain-destination'))).toBe('/jev/decision-corpora/brain-destination');
    expect(DEFAULT_EXCLUDES.filter((entry) => '/jev/decision-corpora/brain-destination/train.jsonl'.startsWith(entry.path)).map((entry) => entry.path))
      .toEqual(['/jev/decision-corpora/']);
  }, 30000);

  // Embedding heads sit beside the Jev heads, under the same directory every walk above already refuses, and are
  // retained in backups for the same reason: a head does not re-derive once its corpus is gone.
  it('keeps embedding heads under data/jev/ and in backups', async () => {
    const [{ PATHS }, { embeddingHeadsDir }, { DEFAULT_EXCLUDES }] = await Promise.all([
      import('../../lib/fileUtils.js'), import('../../lib/jevPaths.js'), import('../backup.js'),
    ]);
    expect(embeddingHeadsDir().slice(PATHS.data.length).replaceAll('\\', '/')).toBe('/jev/embedding-heads');
    expect(DEFAULT_EXCLUDES.filter((entry) => '/jev/embedding-heads/'.startsWith(entry.path))).toEqual([]);
  }, 30000);

  // The candidate's counters are stored beside the decision counters, and its
  // runtime and weights beside the other Python runtimes. Both directories are
  // caught by the walks above; this pins that the files really are there, so a
  // move to a federated directory has to change this test.
  it('keeps the shadow guard candidate in machine-local directories, with its weights out of backups', async () => {
    const [{ PATHS }, paths, { DEFAULT_EXCLUDES }, { CATEGORIES }] = await Promise.all([
      import('../../lib/fileUtils.js'),
      import('../../lib/modelAbuseGuardCandidatePaths.js'),
      import('../backup.js'),
      import('../dataManagerCategories.js'),
    ]);
    const relative = (path) => path.slice(PATHS.data.length).replaceAll('\\', '/');
    expect(paths.guardCandidateDir().startsWith(PATHS.data)).toBe(true);
    expect(relative(paths.guardCandidateDir())).toBe('/python/prompt-guard-candidate');
    for (const path of [paths.guardCandidateVenvDir(), paths.guardCandidateModelDir(), paths.guardCandidateMarkerPath()]) {
      expect(relative(path).startsWith('/python/prompt-guard-candidate/')).toBe(true);
    }
    expect(DEFAULT_EXCLUDES.map((entry) => entry.path)).toContain('/python/');
    // The counters stay where an operator's "clear local LLM data" leaves them.
    expect(CATEGORIES['local-llm'].purgeFilter('abuse-guard-shadow.json')).toBe(false);
    expect(CATEGORIES['local-llm'].purgeFilter('example-assessment.json')).toBe(true);
  }, 30000);

  // Bypass probe — proves the assertions above actually fire.
  it('the guard predicates reject a planted violation', () => {
    expect(['universe', 'jevHead', 'trainedHead', 'layaWorker', 'decisionClassifiers', 'decision_engine', 'decisions', 'embeddingHeads', 'embedding_head', 'embeddings', 'embeddingHeader', 'decisionExamples', 'decision_corpus', 'decisionCorpora', 'examples'].filter(mentionsJev))
      .toEqual(['jevHead', 'trainedHead', 'layaWorker', 'decisionClassifiers', 'decision_engine', 'embeddingHeads', 'embedding_head', 'decisionExamples', 'decision_corpus', 'decisionCorpora']);
    expect(['guardrails', 'candidates', 'abuseGuardShadow', 'abuse-guard-shadow', 'guardCandidate', 'guard_agreement', 'promptGuard', 'injectionGuardCounters', 'shadows'].filter(mentionsJev))
      .toEqual(['abuseGuardShadow', 'abuse-guard-shadow', 'guardCandidate', 'guard_agreement', 'promptGuard', 'injectionGuardCounters']);
    // The planted dir entry carries a NON-jev kind, so only the basename branch
    // can catch it; the trailing entry pins that an ancestor named `jev` is not
    // itself a violation.
    expect(
      [
        { kind: 'image', dir: '/data/images' },
        { kind: 'weights', dir: '/data/jev' },
        { kind: 'counters', dir: '/data/local-llm' },
        { kind: 'runtime', dir: '/data/python' },
        { kind: 'image', dir: '/jev/checkout/data/images' },
      ].filter(namesJevMedia),
    ).toEqual([{ kind: 'weights', dir: '/data/jev' }, { kind: 'counters', dir: '/data/local-llm' }, { kind: 'runtime', dir: '/data/python' }]);
  });
});
