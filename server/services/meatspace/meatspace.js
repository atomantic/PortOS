/**
 * MeatSpace Core Service
 *
 * Config CRUD, sex detection from genome, death clock computation,
 * and LEV 2045 tracker. Reads genome/longevity data from Digital Twin.
 */

import { meatspaceEvents, invalidateMeatspace } from './meatspaceEvents.js';
import { join } from 'node:path';
import { atomicWrite, PATHS, ensureDir, readJSONFile, readJSONFileStrict } from '../../lib/fileUtils.js';
import { queueConfigWrite } from './meatspaceWriteQueues.js';
import { isPlainObject } from '../../lib/objects.js';
import { parseTsMs } from '../../lib/lwwTimestamp.js';
import {
  DEFAULT_MEATSPACE_CONFIG,
  UNTIMED_STAMP,
  derivedProfileStamp,
  isDefaultProfileField,
  patchedProfileFields,
  stampProfileFields
} from '../../lib/meatspaceProfileFields.js';
import { readLocalDailyLog } from './meatspaceDailyLog.js';
import { getSnpIndex } from '../genome.js';
import { mlGetProfileIfEnabled, mlPatchProfileIfEnabled } from '../mortalLoomStore.js';
import { overlayMortalLoomProfile, readEffectiveBirthDate } from './effectiveProfile.js';

// MortalLoom `LifestyleData` uses a subset of PortOS lifestyle fields.
// Only mirror these when writing back to avoid introducing PortOS-only keys.
const MORTALLOOM_LIFESTYLE_KEYS = [
  'smokingStatus', 'exerciseMinutesPerWeek', 'sleepHoursPerNight',
  'dietQuality', 'stressLevel', 'bmi'
];

function pickMortalLoomLifestyle(lifestyle) {
  if (!lifestyle || typeof lifestyle !== 'object') return null;
  const out = {};
  for (const k of MORTALLOOM_LIFESTYLE_KEYS) {
    if (lifestyle[k] !== undefined) out[k] = lifestyle[k];
  }
  return Object.keys(out).length ? out : null;
}

const MEATSPACE_DIR = PATHS.meatspace;
const CONFIG_FILE = join(MEATSPACE_DIR, 'config.json');

// Digital Twin paths (read-only)
const GOALS_FILE = join(PATHS.digitalTwin, 'goals.json');

const SSA_BASELINE = 78.5;

const LEV_TARGET_YEAR = 2045;
const LEV_START_YEAR = 2000;

// === File I/O ===

async function ensureMeatspaceDir() {
  await ensureDir(MEATSPACE_DIR);
}

async function loadConfig() {
  return readJSONFile(CONFIG_FILE, structuredClone(DEFAULT_MEATSPACE_CONFIG), { strict: true });
}

async function saveConfig(config) {
  await ensureMeatspaceDir();
  await atomicWrite(CONFIG_FILE, config, { mode: 0o600, dirMode: 0o700 });
  meatspaceEvents.emit('death-clock:changed', {});
  invalidateMeatspace(['overview', 'alcohol', 'calendar']);
}

// === Sex Detection ===

export async function detectSexFromGenome() {
  const index = await getSnpIndex();
  if (!index) return null;

  let yCount = 0;
  for (const [, snp] of index) {
    if (snp.chromosome === 'Y') yCount++;
  }
  return yCount > 1000 ? 'male' : 'female';
}

// === Lifestyle Adjustments (Pure) ===

export function computeLifestyleAdjustment(lifestyle) {
  if (!lifestyle) return 0;

  let adj = 0;

  // Smoking
  const smoking = lifestyle.smokingStatus || 'never';
  if (smoking === 'never') adj += 0;
  else if (smoking === 'former') adj -= 2;
  else if (smoking === 'current') adj -= 10;

  // Alcohol (from daily average or questionnaire)
  const drinks = lifestyle.alcoholDrinksPerDay;
  if (drinks != null) {
    if (drinks <= 2) adj += 0.5;
    else if (drinks > 3) adj -= 5;
  }

  // Exercise
  const exercise = lifestyle.exerciseMinutesPerWeek ?? 150;
  if (exercise > 150) adj += 2;
  else if (exercise >= 75) adj += 0.5;
  else adj -= 2;

  // Sleep
  const sleep = lifestyle.sleepHoursPerNight ?? 7.5;
  if (sleep >= 7 && sleep <= 9) adj += 1;
  else if (sleep >= 6 && sleep < 7) adj += 0;
  else adj -= 1.5;

  // Diet
  const diet = lifestyle.dietQuality || 'good';
  if (diet === 'excellent') adj += 2;
  else if (diet === 'good') adj += 0.5;
  else if (diet === 'fair') adj += 0;
  else adj -= 3;

  // Stress
  const stress = lifestyle.stressLevel || 'moderate';
  if (stress === 'low') adj += 1;
  else if (stress === 'moderate') adj += 0;
  else adj -= 2;

  // BMI
  const bmi = lifestyle.bmi;
  if (bmi != null) {
    if (bmi >= 18.5 && bmi < 25) adj += 0.5;
    else if (bmi >= 25 && bmi < 30) adj -= 0.5;
    else if (bmi >= 30) adj -= 3;
  }

  return Math.round(adj * 100) / 100;
}

// === Death Clock ===

export function computeDeathClock(birthDate, genomeAdjustedLE, lifestyleAdj) {
  const baseline = genomeAdjustedLE ?? SSA_BASELINE;
  const totalLE = baseline + lifestyleAdj;

  const birth = new Date(birthDate);
  const deathDate = new Date(birth);
  deathDate.setFullYear(deathDate.getFullYear() + Math.floor(totalLE));
  deathDate.setMonth(deathDate.getMonth() + Math.round((totalLE % 1) * 12));

  const now = new Date();
  const msRemaining = deathDate.getTime() - now.getTime();
  const ageYears = (now - birth) / (365.25 * 24 * 60 * 60 * 1000);
  const yearsRemaining = Math.max(0, totalLE - ageYears);
  const healthyYearsRemaining = Math.round(yearsRemaining * 0.85 * 10) / 10;
  const percentComplete = Math.min(100, Math.round((ageYears / totalLE) * 1000) / 10);

  return {
    birthDate,
    deathDate: deathDate.toISOString(),
    msRemaining: Math.max(0, msRemaining),
    lifeExpectancy: {
      baseline: SSA_BASELINE,
      genomeAdjusted: genomeAdjustedLE ?? SSA_BASELINE,
      lifestyleAdjustment: lifestyleAdj,
      total: Math.round(totalLE * 10) / 10
    },
    ageYears: Math.round(ageYears * 100) / 100,
    yearsRemaining: Math.round(yearsRemaining * 100) / 100,
    healthyYearsRemaining,
    percentComplete
  };
}

// === LEV Tracker ===

export function computeLEV(birthDate, adjustedLE) {
  const birthYear = new Date(birthDate).getFullYear();
  const now = new Date();
  const currentYear = now.getFullYear() + now.getMonth() / 12;
  const ageAtLEV = LEV_TARGET_YEAR - birthYear;
  const yearsToLEV = LEV_TARGET_YEAR - currentYear;
  const researchProgress = Math.round(((currentYear - LEV_START_YEAR) / (LEV_TARGET_YEAR - LEV_START_YEAR)) * 1000) / 10;
  const onTrack = adjustedLE > ageAtLEV;

  return {
    targetYear: LEV_TARGET_YEAR,
    ageAtLEV,
    yearsToLEV: Math.round(yearsToLEV * 10) / 10,
    researchProgress: Math.min(100, researchProgress),
    onTrack,
    adjustedLifeExpectancy: adjustedLE
  };
}

// === Exported Service Functions ===

/** Drop a genome-derived sex (keeping a manually entered one) once the genome is deleted. */
export async function clearGenomeDerivedSex() {
  return queueConfigWrite(async () => {
    const config = await loadConfig();
    if (config.sexSource !== 'genome') return false;
    const at = derivedProfileStamp(config, 'sex');
    delete config.sex;
    delete config.sexSource;
    stampProfileFields(config, ['sex'], at);
    await saveConfig(config);
    return true;
  });
}

/**
 * The profile every reader computes from: the local config (birth date migrated
 * from goals.json) with the MortalLoom overlay applied. Never persisted.
 */
async function readEffectiveProfile() {
  const local = await migrateBirthDateFromGoals(await loadConfig());
  return overlayMortalLoomProfile(local, await mlGetProfileIfEnabled());
}

export async function getConfig() {
  const config = await loadConfig();

  // Auto-detect sex from genome if not set
  if (!config.sex) {
    const detectedSex = await detectSexFromGenome();
    if (detectedSex) {
      await queueConfigWrite(async () => {
        const freshConfig = await loadConfig();
        if (freshConfig.sex) return freshConfig;
        const at = derivedProfileStamp(freshConfig, 'sex');
        freshConfig.sex = detectedSex;
        freshConfig.sexSource = 'genome';
        stampProfileFields(freshConfig, ['sex'], at);
        await saveConfig(freshConfig);
        console.log('🧬 Sex auto-detected from genome');
        return freshConfig;
      });
    }
  }

  return readEffectiveProfile();
}

export async function updateConfig(updates) {
  const config = await queueConfigWrite(async () => {
    const config = await loadConfig();
    if (updates.sex !== undefined) config.sex = updates.sex;
    if (updates.sexSource !== undefined) config.sexSource = updates.sexSource;
    if (updates.lifestyle) {
      config.lifestyle = { ...config.lifestyle, ...updates.lifestyle };
    }
    // Every value in a patch was set on purpose, so it is stamped even when unchanged.
    stampProfileFields(config, patchedProfileFields(updates));
    await saveConfig(config);
    return config;
  });

  const mlPatch = {};
  if (updates.sex !== undefined) mlPatch.biologicalSex = updates.sex || null;
  const mlLifestyle = pickMortalLoomLifestyle(updates.lifestyle);
  if (mlLifestyle) mlPatch.lifestyle = mlLifestyle;
  if (Object.keys(mlPatch).length) await mlPatchProfileIfEnabled(mlPatch);

  return overlayMortalLoomProfile(config, await mlGetProfileIfEnabled());
}

export async function updateLifestyle(updates) {
  const config = await queueConfigWrite(async () => {
    const config = await loadConfig();
    config.lifestyle = { ...config.lifestyle, ...updates };
    stampProfileFields(config, patchedProfileFields({ lifestyle: updates }));
    await saveConfig(config);
    return config;
  });

  const mlLifestyle = pickMortalLoomLifestyle(updates);
  if (mlLifestyle) await mlPatchProfileIfEnabled({ lifestyle: mlLifestyle });

  return overlayMortalLoomProfile(config, await mlGetProfileIfEnabled());
}

/**
 * Strict read of the stored `config.json` with no defaults applied: `null` when
 * absent, a throw when present-but-unreadable or not an object.
 */
export async function readStoredConfig() {
  const stored = await readJSONFile(CONFIG_FILE, null, { allowArray: false, strict: true });
  if (stored !== null && !isPlainObject(stored)) throw new Error(`MeatSpace config malformed: ${CONFIG_FILE}`);
  return stored;
}

const presentString = value => typeof value === 'string' && value !== '';

/**
 * Explicit MortalLoom import of a native `HealthProfile` into `config.json`,
 * fill-only: a field the stored config already holds is a local edit and wins.
 * With no stored config the shipped lifestyle defaults are not edits, so the
 * profile's lifestyle values replace them.
 * @returns {Promise<{ filled: string[] }>}
 */
export async function fillConfigFromMortalLoomProfile(profile) {
  return queueConfigWrite(async () => {
    const stored = await readStoredConfig();
    const config = stored ?? structuredClone(DEFAULT_MEATSPACE_CONFIG);
    const storedLifestyle = isPlainObject(stored?.lifestyle) ? stored.lifestyle : {};
    const filled = [];
    if (config.sex == null && presentString(profile.biologicalSex)) {
      config.sex = profile.biologicalSex;
      config.sexSource = 'mortalloom';
      filled.push('sex');
    }
    if (config.birthDate == null && presentString(profile.birthDate)) {
      config.birthDate = profile.birthDate;
      filled.push('birthDate');
    }
    if (isPlainObject(profile.lifestyle)) {
      if (!isPlainObject(config.lifestyle)) config.lifestyle = {};
      for (const [key, value] of Object.entries(profile.lifestyle)) {
        if (value == null || storedLifestyle[key] !== undefined) continue;
        config.lifestyle[key] = value;
        filled.push(`lifestyle.${key}`);
      }
    }
    if (filled.length === 0) return { filled };
    // A profile value equal to the shipped default changes nothing, so it does not become an answer.
    stampProfileFields(config, filled.filter(key => !isDefaultProfileField(config, key)));
    await saveConfig(config);
    return { filled };
  });
}

// === Birth Date (canonical source: meatspace/config.json) ===

async function migrateBirthDateFromGoals(config) {
  if (config.birthDate) return config;
  return queueConfigWrite(async () => {
    const freshConfig = await loadConfig();
    if (freshConfig.birthDate) return freshConfig;
    // Read-only migration source: an unreadable legacy file skips migration without writing either file.
    const goals = await readJSONFile(GOALS_FILE, null);
    if (!goals?.birthDate) return freshConfig;
    freshConfig.birthDate = goals.birthDate;
    // The date is as old as the goals document it came from, not as this read.
    stampProfileFields(freshConfig, ['birthDate'], parseTsMs(goals.updatedAt) === null ? UNTIMED_STAMP : goals.updatedAt);
    await saveConfig(freshConfig);
    console.log(`📅 Migrated birthDate from goals.json to meatspace config`);
    return freshConfig;
  });
}

export async function getBirthDate() {
  const { birthDate } = await readEffectiveProfile();
  return { birthDate };
}

// Like getBirthDate, but reports whether the config read was TRUSTWORTHY (see
// readJSONFileStrict / AGENTS.md's "Sentinel + validate" rule). A corrupt/unreadable
// config.json yields `{ birthDate: null, readable: false }` — distinct from a genuinely
// unset date (`readable: true`) — so consumers (the character enrichment, #2757) can tell a
// user "your birth date is unreadable, fix it" instead of "set your birth date". An ENOENT
// (never-written) config is a trustworthy empty and stays `readable: true`.
export async function getBirthDateStrict() {
  const { ok, value: config } = await readJSONFileStrict(CONFIG_FILE, structuredClone(DEFAULT_MEATSPACE_CONFIG));
  // `ok` only means the JSON parsed — a parseable-but-non-object root (`[]`, `"corrupt"`, a
  // bare number) is still a corrupt config, not a trustworthy "unset". Treat it as unreadable
  // so the CTA prompts "fix" rather than the friendly "set" (#2757, codex review).
  if (!ok || !isPlainObject(config)) return { birthDate: null, readable: false };
  const migrated = await migrateBirthDateFromGoals(config);
  const { birthDate, readable } = await readEffectiveBirthDate(migrated.birthDate);
  return { birthDate, readable };
}

export async function updateBirthDate(birthDate, { syncGoals = true } = {}) {
  // Verify the compatibility mirror before committing the canonical config.
  if (syncGoals) await readJSONFile(GOALS_FILE, null, { strict: true });
  await queueConfigWrite(async () => {
    const config = await loadConfig();
    config.birthDate = birthDate;
    stampProfileFields(config, ['birthDate']);
    await saveConfig(config);
  });

  // Goals and Longevity plan from the date in goals.json
  if (syncGoals) {
    const { mutateGoals } = await import('../identity/store.js');
    await mutateGoals(fresh => {
      fresh.birthDate = birthDate;
      fresh.updatedAt = new Date().toISOString();
      return fresh;
    });
  }

  await mlPatchProfileIfEnabled({ birthDate });

  return { birthDate };
}

const readLongevity = async () => (await import('../identity/longevity.js')).readStoredLongevity();

const isDateString = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function deathClockFor({ birthDate, lifestyle }, longevity) {
  if (!birthDate) {
    return { error: 'Birth date not set. Go to MeatSpace > Age to set it.' };
  }
  // A synced value bypasses the route validation a locally set date goes through.
  if (!isDateString(birthDate)) {
    return { error: 'Birth date is not a valid date. Go to MeatSpace > Age to fix it.' };
  }

  const genomeAdjusted = longevity?.lifeExpectancy?.adjusted ?? null;
  const lifestyleAdj = computeLifestyleAdjustment(lifestyle);

  return {
    ...computeDeathClock(birthDate, genomeAdjusted, lifestyleAdj),
    sleepHoursPerNight: lifestyle?.sleepHoursPerNight
  };
}

function levFor({ birthDate, lifestyle }, longevity) {
  if (!isDateString(birthDate)) return null;

  const genomeAdjusted = longevity?.lifeExpectancy?.adjusted ?? SSA_BASELINE;
  return computeLEV(birthDate, genomeAdjusted + computeLifestyleAdjustment(lifestyle));
}

export async function getDeathClock() {
  const [profile, longevity] = await Promise.all([readEffectiveProfile(), readLongevity()]);
  return deathClockFor(profile, longevity);
}

export async function getLEV() {
  const [profile, longevity] = await Promise.all([readEffectiveProfile(), readLongevity()]);
  return levFor(profile, longevity);
}

export async function getOverview() {
  // One profile read, so the response cannot disagree with itself.
  const [config, longevity, dailyLog] = await Promise.all([
    getConfig(),
    readLongevity(),
    readLocalDailyLog()
  ]);
  const deathClock = deathClockFor(config, longevity);
  const lev = levFor(config, longevity);

  const entryCount = dailyLog.entries?.length || 0;
  const lastEntry = dailyLog.entries?.[entryCount - 1] || null;

  return {
    config,
    deathClock,
    lev,
    summary: {
      totalEntries: entryCount,
      lastEntryDate: lastEntry?.date || null,
      hasGenomeData: deathClock.lifeExpectancy?.genomeAdjusted !== SSA_BASELINE,
      hasLifestyleData: !!config.lifestyle?.smokingStatus
    }
  };
}
