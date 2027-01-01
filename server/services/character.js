/**
 * Character Sheet Service
 *
 * The Character's `level` is **life experience = age**: each year lived is a level
 * (`level = Math.floor(ageYears)`), derived on read from the canonical `birthDate`
 * (see #2673, epic #2672). `xp` survives only as a cumulative stat — it no longer
 * drives level. HP/damage/rest mechanics are retained for backward-compat with a
 * flat maxHp (no longer scaled off level).
 *
 * `skills` (see `characterSkills.js`, #2674) and the `metrics` grid (see
 * `characterMetrics.js`, #2676) are likewise derived on read, from each domain's existing
 * stats — both over ONE shared signal context (`characterSignals.js`) so the signals they
 * have in common are read once per request, not once per registry.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { atomicWrite, ensureDir, readJSONFile, PATHS, sleep } from '../lib/fileUtils.js';
import * as jiraService from './jira.js';
import { listCompletedTaskSummaries } from './cos/cosTaskRepository.js';
import { getBirthDateStrict } from './meatspace/meatspace.js';
import { getCharacterSkills } from './characterSkills.js';
import { getCharacterMetrics } from './characterMetrics.js';
import { createSignalContext } from './characterSignals.js';
import { createMutex } from '../lib/asyncMutex.js';
import { requireDiceNotation } from '../lib/diceNotation.js';
import { supersedingTimestamp } from '../lib/tombstones.js';

const CHARACTER_FILE = path.join(PATHS.data, 'character.json');

// HP is no longer scaled off level (level is now age, which would balloon maxHp). The
// damage/rest mechanics survive for backward-compat against a flat maxHp.
const DEFAULT_MAX_HP = 15;

// Derived fields getCharacter() attaches on read; they are stripped before persisting so a
// stale age-level (or a per-machine usage-derived skill set) never lands on disk or in the
// federated snapshot. `skills` (#2674) and `metrics` (#2676) are per-machine by design — see
// characterSkills.js / characterMetrics.js.
const DERIVED_FIELDS = ['level', 'ageYears', 'skills', 'metrics', 'birthDateStatus'];

/**
 * Copy `record` without any derived field. The single chokepoint for that rule — used by the
 * persist path (saveCharacter), the federation wire projection (getWireCharacter), and
 * dataSync's character merge — so adding a derived field to the list above can't be forgotten
 * at one of the three sites.
 */
export function stripDerivedFields(record) {
  const out = { ...record };
  for (const field of DERIVED_FIELDS) delete out[field];
  return out;
}

// Pure: is `birthDate` a USABLE stored birth date — a real calendar day, not just a string
// `new Date` happens to parse? The canonical stored form is `YYYY-MM-DD` (birthDateInputSchema),
// but legacy/migrated data can be a full ISO timestamp, so accept a `YYYY-MM-DD` prefix
// (optionally followed by a time) and verify the day round-trips. This rejects the cases
// `new Date` silently NORMALIZES — an impossible calendar day (`2021-02-29` → Mar 1,
// `2024-02-30`) or a loose numeric like `"0"` — which would otherwise yield a bogus level
// instead of the "fix your birth date" CTA (#2757, codex review). Non-string / non-date-shaped
// input is not usable.
function usableBirthDate(birthDate) {
  if (typeof birthDate !== 'string') return false;
  const m = birthDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return false;
  // The prefix regex alone would pass "1990-05-10garbage", which the consumers'
  // full-string `new Date(birthDate)` rejects — status would say 'ok' while the
  // level derives null, the exact disagreement this predicate exists to prevent.
  return !Number.isNaN(new Date(birthDate).getTime());
}

// Pure: fractional years lived since birthDate (whole years + progress toward the next
// birthday), or null when birthDate is unset/invalid/future. Uses **calendar** birthdays,
// not a fixed 365.25-day average — averaging would tick the level up to a day early across
// leap years. UTC components are used on both sides so the tick lands on the birthday's UTC
// date regardless of the server's local timezone.
export function ageYearsFromBirthDate(birthDate, now = new Date()) {
  if (!usableBirthDate(birthDate)) return null;
  const birth = new Date(birthDate);
  if (birth.getTime() > now.getTime()) return null;

  // Completed calendar years = how many birthdays have passed.
  let years = now.getUTCFullYear() - birth.getUTCFullYear();
  const lastBirthday = new Date(birth);
  lastBirthday.setUTCFullYear(birth.getUTCFullYear() + years);
  if (lastBirthday.getTime() > now.getTime()) {
    years -= 1;
    lastBirthday.setUTCFullYear(lastBirthday.getUTCFullYear() - 1);
  }
  if (years < 0) return null;

  // Fraction of the way from the last birthday to the next (progress toward next birthday).
  const nextBirthday = new Date(lastBirthday);
  nextBirthday.setUTCFullYear(lastBirthday.getUTCFullYear() + 1);
  const span = nextBirthday.getTime() - lastBirthday.getTime();
  // frac ∈ [0, 1): now is always ≥ lastBirthday and < nextBirthday. Do NOT round the sum —
  // rounding e.g. 25.997 to 25.99→26.00 would push floor(ageYears) to the wrong level a day
  // early. levelFromAge() floors this, and display consumers round the fractional part.
  const frac = span > 0 ? Math.min(0.999999, Math.max(0, (now.getTime() - lastBirthday.getTime()) / span)) : 0;

  return years + frac;
}

// Pure: age-based level = whole years lived. null when age is unknown.
export function levelFromAge(ageYears) {
  return Number.isFinite(ageYears) ? Math.floor(ageYears) : null;
}

// Pure: classify the birth-date state so the "no level" CTA can distinguish a genuinely
// unset date from one that is present-but-unusable (#2757). `levelFromAge(ageYears)` collapses
// all of unset/invalid/future/unreadable into `null`, which the client used to treat uniformly
// as "set your birth date" — telling a user to *set* a date they already entered. This restores
// the sentinel distinction (absent vs failed vs valid — see AGENTS.md) as an explicit status:
//   'unreadable' → the meatspace config could not be read/parsed (getBirthDateStrict readable:false)
//   'unset'      → no birthDate on record
//   'invalid'    → birthDate present but not a usable calendar date (unparseable, or an
//                  impossible/normalized day like 2021-02-29 — see usableBirthDate)
//   'future'     → birthDate is a real date but in the future
//   'ok'         → a usable past birthDate (a real level exists)
// Mirrors ageYearsFromBirthDate's own null cases (via the shared usableBirthDate check) so
// status and level never disagree.
export function birthDateStatusFrom(birthDate, readable = true, now = new Date()) {
  if (!readable) return 'unreadable';
  if (!birthDate) return 'unset';
  if (!usableBirthDate(birthDate)) return 'invalid';
  if (new Date(birthDate).getTime() > now.getTime()) return 'future';
  return 'ok';
}

// Legacy pre-#2673 XP→level curve, retained ONLY for the federation wire projection
// (getWireCharacter) so an older peer — which still levels off XP — receives a level
// consistent with the shared `xp`. NOT used for the live age-based level.
const LEGACY_XP_THRESHOLDS = [
  0, 300, 900, 2700, 6500, 14000, 23000, 34000, 48000, 64000,
  85000, 100000, 120000, 140000, 165000, 195000, 225000, 265000, 305000, 355000
];
function legacyLevelFromXp(xp) {
  const safe = Number.isFinite(xp) ? xp : 0;
  for (let i = LEGACY_XP_THRESHOLDS.length - 1; i >= 0; i--) {
    if (safe >= LEGACY_XP_THRESHOLDS[i]) return i + 1;
  }
  return 1;
}

// --- Cumulative XP accounting across federated histories (#9819) ---
//
// `xp` is a cumulative scalar that every grant writer (addXP/addEvent/syncJiraXP/syncTaskXP)
// bumps alongside an identified event carrying the same amount. Two machines that each take
// a grant while disconnected therefore hold counters that BOTH include the shared history but
// each only one side's new grant — so the merge can neither take `Math.max` (drops the lesser
// grant) nor sum the counters (double-counts the shared history). It reconciles from the
// event ledger instead, and keeps whatever XP the ledger does not explain (a pre-event legacy
// baseline, a hand-edited total) exactly once.

// A usable XP quantity: a finite, non-negative number — anything else (NaN, a numeric string,
// null, a negative) is an invalid historical value and counts as 0, never NaN.
function normalizeXp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// XP represented by the IDENTIFIED events in `events`, each ID counted once (an event without
// an id is not a ledger entry — its XP, if any, stays in the record's unrepresented residual).
function eventXpTotal(events) {
  if (!Array.isArray(events)) return 0;
  const byId = new Map();
  for (const event of events) {
    if (typeof event?.id === 'string' && event.id !== '') byId.set(event.id, normalizeXp(event.xp));
  }
  let total = 0;
  for (const xp of byId.values()) total += xp;
  return total;
}

// Pure: the cumulative XP of a merge. `inputs` are the pre-merge `{ xp, events }` records
// (local and remote); `mergedEvents` is their event union after the existing per-ID LWW.
//   merged xp = max over inputs of each input's UNREPRESENTED residual (xp − its own ledger,
//               floored at 0)  +  the ledger total of the merged events.
// The residual is taken as a max, not a sum, because each input's baseline is the same
// shared pre-ledger history, not an independent grant. Idempotent under redelivery — a
// snapshot already folded in has residual 0 — and symmetric, so both peers converge.
function reconcileXp(inputs, mergedEvents) {
  let baseline = 0;
  for (const input of inputs) {
    baseline = Math.max(baseline, normalizeXp(input?.xp) - eventXpTotal(input?.events));
  }
  return baseline + eventXpTotal(mergedEvents);
}

function createEvent(type, description, overrides = {}) {
  return {
    id: crypto.randomUUID(),
    type,
    description,
    xp: 0,
    damage: 0,
    diceNotation: null,
    diceRolls: [],
    hpRecovered: 0,
    ...overrides,
    timestamp: new Date().toISOString()
  };
}

export function createDefaultCharacter() {
  const now = new Date().toISOString();
  return {
    // Empty = unset. The human-centered Character page (#2677) renders "Your name" / "Add a
    // title" placeholders for an empty name/class, so a fresh install starts blank rather than
    // presenting the old generic "Adventurer" / "Developer" identity (epic #2672). Existing
    // installs keep whatever name/class is already persisted — it's the user's own data, edited
    // inline; deliberately NOT migrated, since character.json carries no "was this the untouched
    // seed?" provenance and a text-only match would erase a user who genuinely chose either word.
    name: '',
    class: '',
    xp: 0,
    hp: DEFAULT_MAX_HP,
    maxHp: DEFAULT_MAX_HP,
    events: [],
    syncedJiraTickets: [],
    syncedTaskIds: [],
    createdAt: now,
    updatedAt: now
  };
}

// --- Typed identity across federated copies ---
//
// The fields a person types carry their own edit time. `updatedAt` moves on every write,
// including creating the blank default record on a new machine, so ordering identity by it
// would let that blank record erase a typed name.
const IDENTITY_FIELDS = ['name', 'class', 'avatarPath'];

// When the typed identity was last set. A record without `identityUpdatedAt` counts as set at
// `updatedAt` only if it holds a value; '' means never.
function identityTime(record) {
  if (typeof record?.identityUpdatedAt === 'string' && record.identityUpdatedAt) return record.identityUpdatedAt;
  return IDENTITY_FIELDS.some((field) => record?.[field]) ? record.updatedAt || '' : '';
}

// Whether the peer's typed identity beats the local one. The answer must not depend on which
// machine asks, so equal identity times fall to `updatedAt` (an older peer renames without
// moving the identity time) and then to the values themselves.
function remoteIdentityWins(local, remote) {
  const values = (record) => JSON.stringify(IDENTITY_FIELDS.map((field) => record[field] ?? ''));
  for (const key of [identityTime, (record) => record.updatedAt || '', values]) {
    const localKey = key(local);
    const remoteKey = key(remote);
    if (localKey !== remoteKey) return remoteKey > localKey;
  }
  return false;
}

// ONE singleton mutation queue for character.json (#9817). Every read-modify-write — local
// edits, XP/damage/rest/events, JIRA/task imports, first-run initialization — and the
// federation merge (applyRemoteSnapshot) enter it BEFORE reading, so two overlapping writers
// can't each build on the same stale snapshot and have the later full-document replace erase the
// earlier one. Only the persist step is inside the queue: slow discovery (JIRA/task lookups)
// happens before entry and derived-field enrichment after exit.
const withCharacterLock = createMutex();

// Read the persisted record (no derived fields), creating the default on first access.
// Caller MUST hold the character lock (the mutex is not re-entrant).
async function readOrInitRaw() {
  const data = await readJSONFile(CHARACTER_FILE, null, { strict: true });
  if (data) return data;
  const character = createDefaultCharacter();
  await ensureDir(PATHS.data);
  await atomicWrite(CHARACTER_FILE, character);
  return character;
}

// Read-only path (getCharacter): lock-free when the record exists — atomicWrite replaces the
// file whole, so a read never sees a torn document — and queued only for first-run init so it
// can't race a mutator's own initialization.
async function loadRawCharacter() {
  const data = await readJSONFile(CHARACTER_FILE, null, { strict: true });
  if (data) return data;
  return withCharacterLock(readOrInitRaw);
}

// Strip derived fields, stamp updatedAt and atomically replace the file. Caller holds the lock.
async function persistRaw(data) {
  await ensureDir(PATHS.data);
  // Never persist derived fields — level is age-derived on read (#2673); skills (#2674) and
  // metrics (#2676) are usage-derived and per-machine. Stripping them keeps stale values off
  // disk and out of the federated character snapshot.
  const persist = stripDerivedFields(data);
  persist.updatedAt = new Date().toISOString();
  await atomicWrite(CHARACTER_FILE, persist);
  return persist;
}

// Serialized read-modify-write. `mutate(character)` edits the FRESH record in place (and may
// return a value); a throw aborts before anything is persisted and releases the queue, so a
// rejected write never wedges later mutations. Enrichment runs after the lock is released.
async function mutateCharacter(mutate) {
  const { persisted, result } = await withCharacterLock(async () => {
    const character = await readOrInitRaw();
    const before = { ...character };
    const priorIdentityTime = identityTime(character);
    const result = await mutate(character);
    if (IDENTITY_FIELDS.some((field) => (character[field] ?? '') !== (before[field] ?? ''))) {
      // Past the prior time even in the same millisecond, or when it came from a clock that runs ahead.
      character.identityUpdatedAt = supersedingTimestamp(priorIdentityTime);
    } else if (priorIdentityTime) {
      // Pin an unstamped identity before persistRaw moves `updatedAt`, so an XP grant or a
      // rest can't make an old name look newly typed.
      character.identityUpdatedAt = priorIdentityTime;
    }
    return { persisted: await persistRaw(character), result };
  });
  return { saved: await enrichCharacter(persisted), result };
}

// Attach the derived read-only fields to a raw record: `ageYears`/`level` from the canonical
// birthDate (#2673), the per-domain `skills` (#2674), and the `metrics` grid (#2676) — the
// latter two from each domain's existing stats. `level` is null when no birthDate is set, so
// callers can render a "set your birth date" prompt. None are ever persisted — see
// DERIVED_FIELDS / saveCharacter.
//
// `withSkills` / `withMetrics: false` skip their registry's fan-out for callers that only
// want the persisted fields plus the age level (the OpenWorld HUD, askService, city
// snapshots) — deriving stats nobody reads is pure waste. ONE signal context is shared by
// both registries, so the signals they have in common cost a single read even with both on.
//
// Skipping OMITS the key rather than setting it to [] or null: an absent `skills`/`metrics`
// means "not computed", which must not be confused with "computed, and every domain is
// empty".
async function enrichCharacter(raw, { withSkills = true, withMetrics = true } = {}) {
  const read = withSkills || withMetrics ? createSignalContext() : null;
  const [{ birthDate, readable }, skills, metrics] = await Promise.all([
    // A thrown read (rather than a corrupt-but-parsed one) is also unreadable, not unset.
    getBirthDateStrict().catch(() => ({ birthDate: null, readable: false })),
    withSkills ? getCharacterSkills(read) : Promise.resolve(undefined),
    withMetrics ? getCharacterMetrics(read) : Promise.resolve(undefined),
  ]);
  // One shared `now` for both derivations so status and level can't disagree at the future
  // boundary (a birthDate a millisecond apart from two separate `new Date()` clocks) — the
  // invariant OpenWorldXpBadge/OpenWorldHudCompact rely on (#2757, claude review).
  const now = new Date();
  const ageYears = ageYearsFromBirthDate(birthDate, now);
  // birthDateStatus (#2757) lets the CTA branch "set" (unset) vs "fix" (invalid/future/unreadable)
  // instead of conflating every null-level case. Derived + stripped like the other DERIVED_FIELDS.
  const birthDateStatus = birthDateStatusFrom(birthDate, readable, now);
  const enriched = { ...raw, ageYears, level: levelFromAge(ageYears), birthDateStatus };
  // Drop any stale persisted key when a registry wasn't computed, so a hand-edited
  // character.json can't pass its own `skills`/`metrics` off as freshly derived.
  if (withSkills) enriched.skills = skills;
  else delete enriched.skills;
  if (withMetrics) enriched.metrics = metrics;
  else delete enriched.metrics;
  return enriched;
}

export async function getCharacter(options = {}) {
  return enrichCharacter(await loadRawCharacter(), options);
}

// Apply a partial patch of human-authored fields (name/class/avatarPath). Reads the RAW
// record so the derived fan-out runs once — on the enriched record saveCharacter returns —
// rather than once here and once again on save.
export async function updateCharacterFields(patch = {}) {
  const { saved } = await mutateCharacter((character) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) character[key] = value;
    }
  });
  return saved;
}

// Federation wire projection: the persisted record plus a backward-compatible integer `level`
// for pre-#2673 peers, whose CharacterSheet indexes XP thresholds by `character.level` and
// NaNs without it. The level is the LEGACY xp-derived value (what those peers compute from the
// same shared `xp`), NOT the age level — deliberately so it stays a pure function of
// `character.json`: the file-mtime checksum that fingerprints the `character` category then
// still invalidates correctly, whereas an age/time-derived level would drift out of sync with
// that checksum on a birthday or a birthDate edit (which touch a different file). It is not
// persisted, and new peers ignore the remote level (applyCharacterRemote no longer merges it),
// so this projection is invisible to same-version installs.
export async function getWireCharacter() {
  // Export participates in a later merge: unreadable state must not masquerade as absence.
  const raw = await readJSONFile(CHARACTER_FILE, null, { strict: true });
  if (!raw) return null;
  // Strip every derived field a hand-edited or legacy character.json might be carrying before
  // it goes out on the wire: `level` is then re-added below as the legacy xp-derived value,
  // but `skills`/`metrics`/`ageYears` must never federate at all (skills and metrics are
  // per-machine — see characterSkills.js / characterMetrics.js — and ageYears is a pure
  // function of the peer's own birthDate). Without
  // this, applyCharacterRemote's no-local branch writes the payload verbatim and a stale key
  // would self-propagate across peers.
  return { ...stripDerivedFields(raw), level: legacyLevelFromXp(raw.xp) };
}

// Replace the whole document with `data`. Queued, but a caller that read the record EARLIER and
// saves it here still commits that stale snapshot — read-modify-write callers must use the
// mutators in this module (they re-read inside the queue). Kept for whole-document replacement
// and for tests.
export async function saveCharacter(data) {
  const persisted = await withCharacterLock(() => persistRaw(data));
  return enrichCharacter(persisted);
}

// Union events by id (LWW by timestamp on a shared id); returns { merged, changed }.
function mergeEventsById(localEvents, remoteEvents) {
  const byId = new Map(localEvents.map(e => [e.id, e]));
  let changed = false;
  for (const remote of remoteEvents) {
    const local = byId.get(remote.id);
    if (!local || (remote.timestamp || '') > (local.timestamp || '')) {
      byId.set(remote.id, remote);
      changed = true;
    }
  }
  return { merged: Array.from(byId.values()), changed };
}

// Federation apply for the `character` sync category (called from dataSync.js). Reads local
// state INSIDE the character queue so it can't interleave with a local mutation: events and
// synced ticket/task ids are unioned, `xp` is reconciled from the event ledger (#9819), the typed identity follows the
// newer identity time, and other scalars follow the newer `updatedAt` (LWW). Derived fields are stripped from both the accepted-remote and merged
// records so a stale age-level / per-machine skills set never lands on disk or re-federates.
export async function applyRemoteSnapshot(remoteData) {
  if (!remoteData) return { applied: false, count: 0 };

  return withCharacterLock(async () => {
    const local = await readJSONFile(CHARACTER_FILE, null, { strict: true });
    if (!local) {
      // No local character — accept remote entirely (an older peer still sends `level`).
      await ensureDir(PATHS.data);
      const accepted = stripDerivedFields(remoteData);
      // Same accounting as the merge below, over a single input: a malformed remote `xp` lands
      // as a valid number instead of null/NaN, and the counter never reads below its own ledger.
      accepted.xp = reconcileXp([accepted], accepted.events);
      await atomicWrite(CHARACTER_FILE, accepted);
      console.log(`🔄 Character sync: accepted remote character`);
      return { applied: true, count: 1 };
    }

    const { merged: mergedEvents, changed: eventsChanged } = mergeEventsById(
      local.events || [],
      remoteData.events || []
    );
    mergedEvents.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));

    const mergedTickets = [...new Set([...(local.syncedJiraTickets || []), ...(remoteData.syncedJiraTickets || [])])];
    const mergedTasks = [...new Set([...(local.syncedTaskIds || []), ...(remoteData.syncedTaskIds || [])])];

    const localTs = local.updatedAt || '';
    const remoteTs = remoteData.updatedAt || '';
    const scalarSource = remoteTs > localTs ? remoteData : local;

    const [identitySource, identityOther] = remoteIdentityWins(local, remoteData)
      ? [remoteData, local]
      : [local, remoteData];

    const merged = {
      ...local,
      // Reconciled from the merged event ledger, not Math.max: independent grants taken on
      // different machines each survive in the event union and must each be counted (#9819).
      xp: reconcileXp([local, remoteData], mergedEvents),
      hp: scalarSource.hp,
      maxHp: scalarSource.maxHp,
      // `level` is age-derived on read (#2673), not persisted — never merge a stale peer level.
      events: mergedEvents,
      syncedJiraTickets: mergedTickets,
      syncedTaskIds: mergedTasks,
      updatedAt: remoteTs > localTs ? remoteTs : localTs
    };

    // A field the winner never had is filled from the other side, whichever machine is merging.
    for (const field of IDENTITY_FIELDS) {
      const value = identitySource[field] ?? identityOther[field];
      if (value !== undefined) merged[field] = value;
    }
    // Record the winning time, even a derived one: the merged `updatedAt` may be newer than it.
    const identityUpdatedAt = identityTime(identitySource);
    if (identityUpdatedAt) merged.identityUpdatedAt = identityUpdatedAt;

    const persisted = stripDerivedFields(merged);
    // Writing down the time an unstamped record already implies is not a change by itself,
    // unless the peer carries the stamp: then copy it so both records match.
    const identityChanged = IDENTITY_FIELDS.some((field) => persisted[field] !== local[field])
      || identityTime(persisted) !== identityTime(local)
      || (Boolean(remoteData.identityUpdatedAt) && persisted.identityUpdatedAt !== local.identityUpdatedAt);
    // A baseline-only change (no new event, older peer timestamp) still moves the counter.
    if (eventsChanged || identityChanged || remoteTs > localTs || persisted.xp !== local.xp) {
      await atomicWrite(CHARACTER_FILE, persisted);
      console.log(`🔄 Character sync: merged ${mergedEvents.length} events`);
      return { applied: true, count: mergedEvents.length };
    }
    return { applied: false, count: 0 };
  });
}

// Persist a freshly-rendered avatar path onto the singleton character. Lets the
// avatar-generation route fold persistence in (it already knows the character
// context) instead of forcing a second `PUT /api/character` round-trip.
export async function setAvatar(avatarPath) {
  const character = await updateCharacterFields({ avatarPath });
  console.log(`🖼️ Character avatar set → ${avatarPath}`);
  return character;
}

export function rollDice(notation) {
  // Bounded before the roll loop: one array entry per die (#13088).
  const { count, sides, modifier } = requireDiceNotation(notation);

  const rolls = [];
  for (let i = 0; i < count; i++) {
    rolls.push(Math.floor(Math.random() * sides) + 1);
  }

  const total = rolls.reduce((sum, r) => sum + r, 0) + modifier;
  return { rolls, modifier, total: Math.max(0, total) };
}

export async function addXP(amount, source, description) {
  const { saved } = await mutateCharacter((character) => {
    character.xp += amount;
    character.events.push(createEvent('xp', description || `Gained ${amount} XP from ${source}`, { xp: amount }));
  });

  console.log(`✨ +${amount} XP (${source}) — total ${saved.xp} XP, level ${saved.level ?? '—'}`);
  // xp no longer drives level (level is age-derived, #2673) — an XP gain never levels up.
  return { character: saved, leveledUp: false, newLevel: saved.level };
}

export async function takeDamage(diceNotation, description) {
  const roll = rollDice(diceNotation);
  const { saved } = await mutateCharacter((character) => {
    character.hp = Math.max(0, character.hp - roll.total);
    character.events.push(createEvent('damage', description || `Took ${roll.total} damage (${diceNotation})`, {
      damage: roll.total, diceNotation, diceRolls: roll.rolls
    }));
  });

  console.log(`💥 ${roll.total} damage (${diceNotation}: [${roll.rolls}]+${roll.modifier}) — ${saved.hp}/${saved.maxHp} HP`);
  return { character: saved, roll, totalDamage: roll.total };
}

export async function takeRest(type) {
  const { saved, result: hpRecovered } = await mutateCharacter((character) => {
    const oldHp = character.hp;

    if (type === 'long') {
      character.hp = character.maxHp;
    } else {
      character.hp = Math.min(character.maxHp, character.hp + Math.floor(character.maxHp * 0.25));
    }

    const recovered = character.hp - oldHp;
    character.events.push(createEvent('rest', `${type === 'long' ? 'Long' : 'Short'} rest — recovered ${recovered} HP`, { hpRecovered: recovered }));
    return recovered;
  });

  console.log(`🛏️ ${type} rest — recovered ${hpRecovered} HP (${saved.hp}/${saved.maxHp})`);
  return { character: saved, hpRecovered };
}

export async function addEvent(event) {
  const roll = event.diceNotation ? rollDice(event.diceNotation) : null;
  const logEntry = createEvent('custom', event.description, {
    xp: event.xp || 0,
    damage: roll ? roll.total : 0,
    diceNotation: event.diceNotation || null,
    diceRolls: roll ? roll.rolls : []
  });

  const { saved } = await mutateCharacter((character) => {
    if (event.xp) character.xp += event.xp;
    if (roll) character.hp = Math.max(0, character.hp - roll.total);
    character.events.push(logEntry);
  });

  console.log(`📝 Custom event ${logEntry.id}: xp=${logEntry.xp} damage=${logEntry.damage}`);
  return { character: saved, event: logEntry, leveledUp: false };
}

export async function syncJiraXP() {
  // Slow discovery (JIRA round-trips plus a rate-limit sleep) runs BEFORE the character queue
  // so it can't hold up unrelated edits; the already-synced check is redone against the fresh
  // record inside the queue (#9817), so a concurrent sync or federation merge can't double-grant.
  const config = await jiraService.getInstances();
  const instances = config.instances || {};
  const doneTickets = [];
  const failedProjects = [];
  const instanceCount = Object.keys(instances).length;

  for (const [instanceId] of Object.entries(instances)) {
    let projects;
    try {
      projects = await jiraService.getProjects(instanceId);
    } catch (err) {
      // Handled and reported to the caller via failedProjects, so not a warn-level event.
      console.log(`🎫 Could not fetch projects for JIRA instance ${instanceId}: ${err.message}`);
      failedProjects.push({ project: instanceId, reason: err.message });
      continue;
    }

    for (let i = 0; i < projects.length; i++) {
      if (i > 0) await sleep(500); // Rate-limit JIRA API calls
      const project = projects[i];
      let tickets;
      try {
        tickets = await jiraService.fetchMyCurrentSprintTickets(instanceId, project.key);
      } catch (err) {
        console.log(`🎫 Could not fetch tickets for ${project.key}: ${err.message}`);
        failedProjects.push({ project: project.key, reason: err.message });
        continue;
      }
      doneTickets.push(...tickets.filter(t => t.statusCategory === 'Done' || t.status === 'Done'));
    }
  }

  const { saved, result } = await mutateCharacter((character) => {
    character.syncedJiraTickets ??= [];
    const syncedTicketSet = new Set(character.syncedJiraTickets);
    let totalXP = 0;
    let ticketCount = 0;
    for (const ticket of doneTickets) {
      if (syncedTicketSet.has(ticket.key)) continue;

      const xp = (ticket.storyPoints || 1) * 50;
      character.xp += xp;
      totalXP += xp;
      ticketCount++;
      syncedTicketSet.add(ticket.key);
      character.syncedJiraTickets.push(ticket.key);
      character.events.push(createEvent('xp', `JIRA ${ticket.key}: ${ticket.summary} (${ticket.storyPoints || 0} pts)`, { xp }));
    }
    return { totalXP, ticketCount };
  });

  console.log(`🎫 Synced ${result.ticketCount} JIRA tickets for ${result.totalXP} XP`);
  return { character: saved, synced: result.ticketCount, xpGained: result.totalXP, instanceCount, failedProjects, leveledUp: false };
}

export async function syncTaskXP() {
  // Every completed task, not only the recent working set: one that finished
  // before this sync ran must still earn its XP. Summaries carry no prompt bodies.
  const completed = await listCompletedTaskSummaries();

  const { saved, result } = await mutateCharacter((character) => {
    character.syncedTaskIds ??= [];
    const syncedTaskIdSet = new Set(character.syncedTaskIds);
    let totalXP = 0;
    let taskCount = 0;
    for (const task of completed) {
      if (syncedTaskIdSet.has(task.id)) continue;

      const xp = 25;
      character.xp += xp;
      totalXP += xp;
      taskCount++;
      syncedTaskIdSet.add(task.id);
      character.syncedTaskIds.push(task.id);
      character.events.push(createEvent('xp', `Task: ${task.title || task.description || task.id}`, { xp }));
    }
    return { totalXP, taskCount };
  });

  console.log(`✅ Synced ${result.taskCount} tasks for ${result.totalXP} XP`);
  return { character: saved, synced: result.taskCount, xpGained: result.totalXP, leveledUp: false };
}
