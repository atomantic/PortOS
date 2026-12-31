/**
 * MeatSpace health, genome, POST, memory-practice, and atomic POST training-run APIs.
 */

import { request, singleFlightRead, invalidateReads } from './apiCore.js';
import { markPostCompletedTodayIfCompleted } from '../lib/postCompletionCache.js';

const afterPostCompletion = (write, requestData) => Promise.resolve(write).then((result) => {
  markPostCompletedTodayIfCompleted({
    requestedStatus: requestData?.status,
    resultStatus: result?.status,
    hasEvidence: result?.activityEvidence !== false,
  });
  return result;
});

// MeatSpace - Genome
export const getGenomeSummary = (options = {}) => request('/meatspace/genome', options);
export const uploadGenomeFile = (content, filename) => request('/meatspace/genome/upload', {
  method: 'POST',
  body: JSON.stringify({ content, filename })
});
export const scanGenomeMarkers = () => request('/meatspace/genome/scan', { method: 'POST' });
export const searchGenomeSNP = (rsid) => request('/meatspace/genome/search', {
  method: 'POST',
  body: JSON.stringify({ rsid })
});
export const saveGenomeMarker = (data) => request('/meatspace/genome/markers', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateGenomeMarkerNotes = (id, notes, options = {}) => request(`/meatspace/genome/markers/${encodeURIComponent(id)}/notes`, {
  method: 'PUT',
  body: JSON.stringify({ notes }),
  ...options
});
export const deleteGenomeMarker = (id) => request(`/meatspace/genome/markers/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const deleteGenomeData = () => request('/meatspace/genome', { method: 'DELETE' });

// MeatSpace - Genome ClinVar
export const getClinvarStatus = () => request('/meatspace/genome/clinvar/status');
export const syncClinvar = (requestId, options) => request('/meatspace/genome/clinvar/sync', { method: 'POST', ...(requestId ? { body: JSON.stringify({ requestId }) } : {}), ...options });
export const scanClinvar = () => request('/meatspace/genome/clinvar/scan', { method: 'POST' });

// MeatSpace - Epigenetic Lifestyle Tracking
export const getEpigeneticInterventions = (options = {}) => request('/meatspace/genome/epigenetic', options);
export const getEpigeneticRecommendations = (categories = [], options = {}) =>
  request(`/meatspace/genome/epigenetic/recommendations${categories.length ? `?${new URLSearchParams({ categories: categories.join(',') })}` : ''}`, options);
export const getEpigeneticCompliance = (days = 30, options) =>
  request(`/meatspace/genome/epigenetic/compliance?${new URLSearchParams({ days })}`, options);
export const addEpigeneticIntervention = (data) => request('/meatspace/genome/epigenetic', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const logEpigeneticEntry = (id, entry) => request(`/meatspace/genome/epigenetic/${encodeURIComponent(id)}/log`, {
  method: 'POST',
  body: JSON.stringify(entry)
});
export const updateEpigeneticIntervention = (id, updates) => request(`/meatspace/genome/epigenetic/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(updates)
});
export const deleteEpigeneticIntervention = (id) => request(`/meatspace/genome/epigenetic/${encodeURIComponent(id)}`, {
  method: 'DELETE'
});

// MeatSpace - Health Tracker
export const getMeatspaceOverview = () => request('/meatspace');
export const getMeatspaceConfig = (options = {}) => request('/meatspace/config', options);
export const updateMeatspaceConfig = (data) => request('/meatspace/config', {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const getMeatspaceBirthDate = (options = {}) => request('/meatspace/birth-date', options);
export const setMeatspaceBirthDate = (birthDate) => request('/meatspace/birth-date', {
  method: 'PUT',
  body: JSON.stringify({ birthDate })
});
export const getDeathClock = (options) => request('/meatspace/death-clock', options);
export const getMeatspaceLoggingStats = (options = {}) => request('/meatspace/logging-stats', options);
export const getAlcoholSummary = (options = {}) => request('/meatspace/alcohol', options);
export const getDailyAlcohol = (from, to, options = {}) => {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return request(`/meatspace/alcohol/daily?${params}`, options);
};
export const logAlcoholDrink = (data) => request('/meatspace/alcohol/log', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateAlcoholDrink = (date, index, data) => request(`/meatspace/alcohol/log/${encodeURIComponent(date)}/${encodeURIComponent(index)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const removeAlcoholDrink = (date, index, id) => request(`/meatspace/alcohol/log/${encodeURIComponent(date)}/${encodeURIComponent(index)}${id ? `?${new URLSearchParams({ id })}` : ''}`, {
  method: 'DELETE'
});
export const getCustomDrinks = (options = {}) => request('/meatspace/alcohol/custom-drinks', options);
export const addCustomDrink = (data, options = {}) => request('/meatspace/alcohol/custom-drinks', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateCustomDrink = (index, data, options = {}) => request(`/meatspace/alcohol/custom-drinks/${encodeURIComponent(index)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const removeCustomDrink = (index) => request(`/meatspace/alcohol/custom-drinks/${encodeURIComponent(index)}`, {
  method: 'DELETE'
});
export const getNicotineSummary = (options = {}) => request('/meatspace/nicotine', options);
export const getDailyNicotine = (from, to, options = {}) => {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return request(`/meatspace/nicotine/daily?${params}`, options);
};
export const logNicotine = (data) => request('/meatspace/nicotine/log', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateNicotineEntry = (date, index, data) => request(`/meatspace/nicotine/log/${encodeURIComponent(date)}/${encodeURIComponent(index)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const removeNicotineEntry = (date, index, id) => request(`/meatspace/nicotine/log/${encodeURIComponent(date)}/${encodeURIComponent(index)}${id ? `?${new URLSearchParams({ id })}` : ''}`, {
  method: 'DELETE'
});
export const getCustomNicotineProducts = (options = {}) => request('/meatspace/nicotine/custom-products', options);
export const addCustomNicotineProduct = (data, options = {}) => request('/meatspace/nicotine/custom-products', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateCustomNicotineProduct = (index, data, options = {}) => request(`/meatspace/nicotine/custom-products/${encodeURIComponent(index)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const removeCustomNicotineProduct = (index) => request(`/meatspace/nicotine/custom-products/${encodeURIComponent(index)}`, {
  method: 'DELETE'
});
export const getBloodTests = (options = {}) => request('/meatspace/blood', options);
export const removeBloodTest = (id, options = {}) => request(`/meatspace/blood/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options
});
export const getBodyHistory = (options = {}) => request('/meatspace/body', options);
export const addBodyEntry = (data, options = {}) => request('/meatspace/body', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const removeBodyEntry = (id, options = {}) => request(`/meatspace/body/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options
});
export const getBloodPressure = (options = {}) => request('/meatspace/blood-pressure', options);
export const addBloodPressure = (data, options = {}) => request('/meatspace/blood-pressure', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const removeBloodPressure = (date, options = {}) => request(`/meatspace/blood-pressure/${encodeURIComponent(date)}`, {
  method: 'DELETE',
  ...options
});
export const getWorkouts = (options = {}) => request('/meatspace/workouts', options);
export const addWorkout = (data, options = {}) => request('/meatspace/workouts', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const removeWorkout = (id, options = {}) => request(`/meatspace/workouts/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options
});
export const getEpigeneticTests = (options = {}) => request('/meatspace/epigenetic', options);
export const removeEpigeneticTest = (id, options = {}) => request(`/meatspace/epigenetic/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options
});
export const getEyeExams = (options = {}) => request('/meatspace/eyes', options);
export const addEyeExam = (data) => request('/meatspace/eyes', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateEyeExam = (id, data) => request(`/meatspace/eyes/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const removeEyeExam = (id) => request(`/meatspace/eyes/${encodeURIComponent(id)}`, {
  method: 'DELETE'
});

// MeatSpace - POST (Power On Self Test)
export const getPostConfig = (options) => request('/meatspace/post/config', options);
export const getPostBenchmarkProtocol = (options = {}) => request('/meatspace/post/benchmark/protocol', options);
// `options` lets a caller that owns its own error UI pass `{ silent: true }` so
// the failure only toasts once (see AGENTS.md's silent-vs-toasting convention).
export const updatePostConfig = (data, options = {}) => request('/meatspace/post/config', {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const getPostSessions = (from, to, options = {}) => {
  const { summary, ...requestOptions } = options || {};
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (summary) params.set('summary', 'true');
  return request(`/meatspace/post/sessions?${params}`, requestOptions);
};
export const getPostSession = (id, options = {}) => request(`/meatspace/post/sessions/${encodeURIComponent(id)}`, options);
export const submitPostSession = (data, options = {}) => afterPostCompletion(request('/meatspace/post/sessions', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
}), data);
export const getPostStats = (days, options = {}) => request(`/meatspace/post/stats${days != null ? `?${new URLSearchParams({ days })}` : ''}`, options);
export const getPostProgress = (days, options = {}) => request(
  `/meatspace/post/progress${days != null ? `?${new URLSearchParams({ days })}` : ''}`,
  options
);
export const getPostAdaptivePreview = (options) => request('/meatspace/post/adaptive-preview', options);
// Mastered-but-inactive skills due for a maintenance review (issue #2096). The
// launcher mixes these into a Quick session as labeled review reps. Silent — the
// caller degrades to a normal Quick session if this fails.
export const getPostReviewReps = (limit, options = {}) => request(
  `/meatspace/post/review/reps${limit != null ? `?${new URLSearchParams({ limit })}` : ''}`,
  { silent: true, ...options }
);
// Ordered "what to practice next" recommendations (issue #2100). Silent — the
// launcher/widget degrade gracefully (hide the panel) if this fails.
export const getPostRecommendations = (limit, options = {}) => request(
  `/meatspace/post/recommendations${limit != null ? `?${new URLSearchParams({ limit })}` : ''}`,
  { silent: true, ...options }
);

const LEGACY_RUN_LADDER_TYPES = ['doubling-chain', 'serial-subtraction', 'estimation'];

function isLadderProgressObject(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Number.isInteger(value.level)
    && Array.isArray(value.levels)
  );
}

function normalizeLegacyLadderProgress(entry, sampleUnit, { normalizeZeroBased = false } = {}) {
  if (!isLadderProgressObject(entry)) return null;
  const { ladder: _ladder, ...rest } = entry;
  const levels = normalizeZeroBased
    ? rest.levels.map((rung, idx) => {
      const difficulty = rung.difficulty ?? (rung.level === idx ? idx + 1 : rung.level);
      return {
        ...rung,
        level: idx,
        difficulty,
        label: rung.label || `Level ${difficulty}`,
      };
    })
    : rest.levels.map((rung, idx) => ({
      ...rung,
      level: Number.isInteger(rung.level) ? rung.level : idx,
    }));
  return {
    ...rest,
    sampleUnit: rest.sampleUnit ?? sampleUnit,
    levels,
  };
}

export const getPostMathProgress = async (options) => {
  try {
    return await request('/meatspace/post/math-progress', options);
  } catch (err) {
    if (err?.status !== 404) throw err;
    const [multiplication, powers, adaptivePreview] = await Promise.all([
      request('/meatspace/post/multiplication-progress', options),
      request('/meatspace/post/powers-progress', options),
      request('/meatspace/post/adaptive-preview', options).catch(() => null),
    ]);
    const out = {};
    const mulNorm = normalizeLegacyLadderProgress(multiplication, 'questions');
    if (mulNorm) out.multiplication = mulNorm;
    const powNorm = normalizeLegacyLadderProgress(powers, 'questions');
    if (powNorm) out.powers = powNorm;

    const previewDrills = adaptivePreview?.drills;
    if (previewDrills && typeof previewDrills === 'object') {
      for (const type of LEGACY_RUN_LADDER_TYPES) {
        const entry = previewDrills[type];
        if (entry?.ladder) {
          const norm = normalizeLegacyLadderProgress(entry, 'runs');
          if (norm) out[type] = norm;
        }
      }
      const numeracyEntry = previewDrills['applied-numeracy'];
      if (numeracyEntry?.ladder) {
        const norm = normalizeLegacyLadderProgress(numeracyEntry, 'runs', { normalizeZeroBased: true });
        if (norm) out['applied-numeracy'] = norm;
      }
    }
    return out;
  }
};
// `options` so a caller with its own catch can pass `{ silent: true }` and not
// double-report — both current callers fetch this in the background.
export const getPostCognitiveProgress = (options) => request('/meatspace/post/cognitive-progress', options);
export const generatePostDrill = (type, config = {}, providerId, model, options = {}) => {
  const { benchmark, ...requestOptions } = options;
  return request('/meatspace/post/drill', {
    method: 'POST',
    body: JSON.stringify({
      type,
      config,
      ...(providerId && { providerId }),
      ...(model && { model }),
      ...(benchmark && { benchmark }),
    }),
    ...requestOptions
  });
};
export const scorePostLlmDrill = (type, drillData, responses, timeLimitMs, providerId, model, options = {}) =>
  request('/meatspace/post/score-llm', {
    method: 'POST',
    body: JSON.stringify({ type, drillData, responses, timeLimitMs, ...(providerId && { providerId }), ...(model && { model }) }),
    ...options
  });
// Standalone rhetoric attempts are evaluated one at a time in the trainer's
// background queue. Callers own the inline failure state, so they should pass
// `{ silent: true }` here rather than making a provider hiccup interrupt the
// next prompt.
export const evaluateRhetoricAttempt = (data, options = {}) => request('/meatspace/post/rhetoric/evaluate', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const getPostDrillCacheStatus = (options) => request('/meatspace/post/drill-cache/status', options);
export const fillPostDrillCache = (types, providerId, model) => request('/meatspace/post/drill-cache/fill', {
  method: 'POST',
  body: JSON.stringify({ ...(types && { types }), ...(providerId && { providerId }), ...(model && { model }) })
});

// MeatSpace - POST Memory Builder
export const getMemoryItems = (options = {}) => request('/meatspace/post/memory-items', options);
export const getMemoryItem = (id, options) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}`, { ...options, method: 'GET' });
export const createMemoryItem = (data, options = {}) => request('/meatspace/post/memory-items', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateMemoryItem = (id, data, options = {}) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteMemoryItem = (id) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}`, {
  method: 'DELETE'
});
export const submitMemoryPractice = (id, data) => afterPostCompletion(request(`/meatspace/post/memory-items/${encodeURIComponent(id)}/practice`, {
  method: 'POST',
  body: JSON.stringify(data)
}), data);
export const attestMemoryMastery = (id, options = {}) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}/attest-mastery`, {
  method: 'POST',
  body: JSON.stringify({ acknowledged: true }),
  ...options
});
export const getMemoryMastery = (id, options) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}/mastery`, options);
export const getChunkMastery = (id, options = {}) => request(`/meatspace/post/memory-items/${encodeURIComponent(id)}/chunk-mastery`, options);

// MeatSpace - POST Learn decks
const learnDeckPath = (id) => `/meatspace/post/learn/decks/${encodeURIComponent(id)}`;
export const getLearnDecks = (options = {}) => request('/meatspace/post/learn/decks', options);
export const getLearnDeck = (id, options = {}) => request(learnDeckPath(id), options);
export const createLearnDeck = (data, options = {}) => request('/meatspace/post/learn/decks', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const getStarterDecks = (options = {}) => request('/meatspace/post/learn/starters', options);
export const addStarterDeck = (id, options = {}) => request(`/meatspace/post/learn/starters/${encodeURIComponent(id)}`, { method: 'POST', ...options });
export const addLearnCards = (id, cards, options = {}) => request(`${learnDeckPath(id)}/cards`, {
  method: 'POST',
  body: JSON.stringify({ cards }),
  ...options
});
export const deleteLearnCard = (id, cardId, options = {}) => request(`${learnDeckPath(id)}/cards/${encodeURIComponent(cardId)}`, {
  method: 'DELETE',
  ...options
});
export const deleteLearnDeck = (id, options = {}) => request(learnDeckPath(id), { method: 'DELETE', ...options });

// MeatSpace - POST Training Log
export const submitTrainingEntry = (data, options = {}) => afterPostCompletion(request('/meatspace/post/training', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
}), data);
export const submitTrainingRun = (data, options = {}) => afterPostCompletion(request('/meatspace/post/training/runs', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
}), data);
export const getTrainingStats = (days, options) => request(`/meatspace/post/training/stats${days != null ? `?${new URLSearchParams({ days })}` : ''}`, options);

// MeatSpace - POST Morse Trainer progress (server-side Koch level, round history,
// accuracy/WPM trends, per-character confusion matrix). Callers own their error
// UI (fire-and-forget from the trainer), so pass { silent: true }.
const afterMorseWrite = (write) => write
  .finally(() => invalidateReads('/meatspace/post/morse/progress'));
export const submitMorseRound = (data, options = {}) => afterMorseWrite(request('/meatspace/post/morse/rounds', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
}));
export const getMorseProgress = (days, options = {}) => {
  const query = days != null ? `?${new URLSearchParams({ days })}` : '';
  const { signal, ...shared } = options;
  return singleFlightRead(`/meatspace/post/morse/progress${query}`,
    () => request(`/meatspace/post/morse/progress${query}`, shared), options, { signalSafe: true });
};
export const updateMorseLevel = (data, options = {}) => afterMorseWrite(request('/meatspace/post/morse/level', {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
}));

// Life Calendar
export const getLifeCalendar = (options) => request('/meatspace/calendar', options);
export const getActivities = (options = {}) => request('/meatspace/activities', options);
export const addActivity = (data) => request('/meatspace/activities', {
  method: 'POST', body: JSON.stringify(data)
});
// `target` is `{ id }` (preferred) or `{ name }` for a row stored before ids;
// the server refuses a stale one with 409 ACTIVITY_MOVED. `{}` is index-only.
const activityTargetQuery = (target) => new URLSearchParams(Object.entries(target).filter(([, v]) => v)).toString();
export const removeActivity = (index, target = {}, options = {}) => {
  const query = activityTargetQuery(target);
  return request(`/meatspace/activities/${encodeURIComponent(index)}${query ? `?${query}` : ''}`, { method: 'DELETE', ...options });
};
export const updateActivity = (index, target = {}, data, options = {}) => {
  const query = activityTargetQuery(target);
  return request(`/meatspace/activities/${encodeURIComponent(index)}${query ? `?${query}` : ''}`, {
    method: 'PUT', body: JSON.stringify(data), ...options,
  });
};
export const addLifeEvent = (data) => request('/meatspace/life-events', {
  method: 'POST', body: JSON.stringify(data)
});
export const updateLifeEvent = (id, data) => request(`/meatspace/life-events/${encodeURIComponent(id)}`, {
  method: 'PUT', body: JSON.stringify(data)
});
export const removeLifeEvent = (id) => request(`/meatspace/life-events/${encodeURIComponent(id)}`, { method: 'DELETE' });
