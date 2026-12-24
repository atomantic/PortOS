import { getGenomeSummary } from '../genome.js';
import { isStatedChronotype, readChronotype } from './chronotype.js';
import { isStatedLongevity, readStoredLongevity } from './longevity.js';
import { getTasteProfile } from '../taste-questionnaire.js';
import {
  IDENTITY_FILE,
  GOALS_FILE,
  DEFAULT_IDENTITY,
  DEFAULT_GOALS,
  ensureIdentityDir,
  loadJSON
} from './store.js';
import { readEffectiveBirthDate } from '../meatspace/effectiveProfile.js';

export async function getIdentityStatus() {
  await ensureIdentityDir();
  const identity = await loadJSON(IDENTITY_FILE, DEFAULT_IDENTITY);

  // Check genome status
  const genomeSummary = await getGenomeSummary();
  if (genomeSummary?.uploaded) {
    // A scan also saves the curated markers that the file does not contain.
    const markerCount = (genomeSummary.markerCount ?? 0) - (genomeSummary.statusCounts?.not_found ?? 0);
    identity.sections.genome = {
      status: markerCount > 0 ? 'active' : 'pending',
      label: 'Genome',
      markerCount,
      updatedAt: genomeSummary.uploadedAt
    };
  } else {
    identity.sections.genome = { status: 'unavailable', label: 'Genome', updatedAt: null };
  }

  // Check chronotype status
  const chronotype = await readChronotype();
  if (isStatedChronotype(chronotype)) {
    identity.sections.chronotype = {
      status: 'active',
      label: 'Chronotype',
      type: chronotype.type,
      confidence: chronotype.confidence,
      updatedAt: chronotype.derivedAt
    };
  } else {
    identity.sections.chronotype = {
      status: genomeSummary?.uploaded ? 'pending' : 'unavailable',
      label: 'Chronotype',
      updatedAt: null
    };
  }

  // Check longevity status
  const longevity = await readStoredLongevity();
  if (isStatedLongevity(longevity)) {
    const markerCount = Object.keys(longevity.longevityMarkers).length +
      Object.keys(longevity.cardiovascularMarkers).length;
    identity.sections.longevity = {
      status: 'active',
      label: 'Longevity',
      markerCount,
      adjustedLifeExpectancy: longevity.lifeExpectancy?.adjusted,
      confidence: longevity.confidence,
      updatedAt: longevity.derivedAt
    };
  } else {
    identity.sections.longevity = {
      status: genomeSummary?.uploaded ? 'pending' : 'unavailable',
      label: 'Longevity',
      updatedAt: null
    };
  }

  // Check aesthetics (taste profile) status
  const tasteProfile = await getTasteProfile();
  if (tasteProfile?.completedCount > 0) {
    identity.sections.aesthetics = {
      status: tasteProfile.overallPercentage >= 100 ? 'active' : 'pending',
      label: 'Aesthetics',
      completedSections: tasteProfile.completedCount,
      totalSections: tasteProfile.totalSections,
      updatedAt: tasteProfile.lastSessionAt
    };
  } else {
    identity.sections.aesthetics = { status: 'unavailable', label: 'Aesthetics', updatedAt: null };
  }

  // Goals status — check goals.json for user-defined goals
  const goalsData = await loadJSON(GOALS_FILE, DEFAULT_GOALS);
  const activeGoals = goalsData.goals?.filter(g => g.status === 'active') || [];
  const birth = await readEffectiveBirthDate(goalsData.birthDate);
  if (activeGoals.length > 0) {
    identity.sections.goals = {
      status: 'active',
      label: 'Goals',
      goalCount: activeGoals.length,
      hasBirthDate: !!birth.birthDate,
      ...(!birth.readable && { birthDateUnreadable: true }),
      updatedAt: goalsData.updatedAt
    };
  } else if (birth.birthDate) {
    identity.sections.goals = {
      status: 'pending',
      label: 'Goals',
      hasBirthDate: true,
      updatedAt: goalsData.updatedAt
    };
  } else {
    identity.sections.goals = { status: 'unavailable', label: 'Goals', updatedAt: null };
  }

  identity.updatedAt = new Date().toISOString();

  return identity;
}
