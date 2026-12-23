/**
 * Digital twin status + summary.
 */

import { request } from './apiCore.js';
import { readExportDownload } from './apiDownload.js';

// Digital Twin - Status & Summary
export const getDigitalTwinStatus = (options) => request('/digital-twin', options);

// Digital Twin - Documents
export const getDigitalTwinDocuments = (options = {}) => request('/digital-twin/documents', options);
export const getDigitalTwinDocument = (id, options = {}) => request(`/digital-twin/documents/${encodeURIComponent(id)}`, options);
export const createDigitalTwinDocument = (data, options = {}) => request('/digital-twin/documents', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateDigitalTwinDocument = (id, data, options = {}) => request(`/digital-twin/documents/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteDigitalTwinDocument = (id) => request(`/digital-twin/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });

// Digital Twin - Testing
export const getDigitalTwinTests = (options) => request('/digital-twin/tests', options);
export const runDigitalTwinTests = (providerId, model, testIds = null, personaId = null) => request('/digital-twin/tests/run', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, testIds, personaId })
});
export const runDigitalTwinMultiTests = (providers, testIds = null, personaId = null, requestId = undefined) => request('/digital-twin/tests/run-multi', {
  method: 'POST',
  body: JSON.stringify({ providers, testIds, personaId, requestId })
});
export const getDigitalTwinTestHistory = (limit = 10, options) => request(`/digital-twin/tests/history?${new URLSearchParams({ limit })}`, options);

// Digital Twin - Values-Alignment Testing (M34 P6)
export const getValuesAlignmentTests = (options = {}) => request('/digital-twin/values-tests', options);
export const runValuesAlignmentTests = (providerId, model, testIds = null, personaId = null, options = {}) => request('/digital-twin/values-tests/run', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, testIds, personaId }),
  ...options
});
export const getValuesAlignmentTestHistory = (limit = 10, options = {}) => request(`/digital-twin/values-tests/history?${new URLSearchParams({ limit })}`, options);

// Digital Twin - Adversarial Boundary Testing (M34 P6)
export const getAdversarialTests = (options = {}) => request('/digital-twin/adversarial-tests', options);
export const runAdversarialTests = (providerId, model, testIds = null, personaId = null, options = {}) => request('/digital-twin/adversarial-tests/run', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, testIds, personaId }),
  ...options
});
export const getAdversarialTestHistory = (limit = 10, options = {}) => request(`/digital-twin/adversarial-tests/history?${new URLSearchParams({ limit })}`, options);

// Digital Twin - Multi-Turn Conversation Testing (M34 P6)
export const getMultiTurnTests = (options = {}) => request('/digital-twin/multi-turn-tests', options);
export const runMultiTurnTests = (providerId, model, testIds = null, personaId = null, options = {}) => request('/digital-twin/multi-turn-tests/run', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, testIds, personaId }),
  ...options
});
export const getMultiTurnTestHistory = (limit = 10, options = {}) => request(`/digital-twin/multi-turn-tests/history?${new URLSearchParams({ limit })}`, options);
export const getDigitalTwinEnrichProgress = (options) => request('/digital-twin/enrich/progress', options);
export const getDigitalTwinEnrichQuestion = (category, providerOverride, modelOverride, skipIndices, { structuredOnly, ...options } = {}) => request('/digital-twin/enrich/question', {
  method: 'POST',
  body: JSON.stringify({ category, providerOverride, modelOverride, ...(skipIndices?.length ? { skipIndices } : {}), ...(structuredOnly ? { structuredOnly: true } : {}) }),
  ...options
});
export const submitDigitalTwinEnrichAnswer = (data, options = {}) => request('/digital-twin/enrich/answer', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});

// Digital Twin - Export
export const getDigitalTwinExportFormats = (options = {}) => request('/digital-twin/export/formats', options);
export const exportDigitalTwin = (format, documentIds = null, includeDisabled = false) => request('/digital-twin/export', {
  method: 'POST',
  body: JSON.stringify({ format, documentIds, includeDisabled })
});

// Digital Twin - Live Avatar Bio. GET is deterministic (no LLM, safe on load);
// polish is an explicit provider call that rewrites the draft into first-person.
export const getAvatarBio = (length = 'persona', options = {}) =>
  request(`/digital-twin/avatar-bio?length=${encodeURIComponent(length)}`, options);
export const polishAvatarBio = (providerId, model, length = 'persona', options = {}) =>
  request('/digital-twin/avatar-bio/polish', {
    method: 'POST',
    body: JSON.stringify({
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
      length,
    }),
    ...options
  });

// Legacy Export (portable identity bundle) — #901 Phase 1 server foundation:
// `GET /api/legacy-export/preview` + `POST /api/legacy-export`. The preview is
// cheap enough to call on page load; the bundle build streams a zip attachment.
export const getLegacyExportPreview = (options) => request('/legacy-export/preview', options);
export const downloadLegacyExport = async ({ sections = null, includePdf = false } = {}, options = {}) => {
  const response = await request('/legacy-export', {
    method: 'POST',
    body: JSON.stringify({ ...(sections ? { sections } : {}), ...(includePdf ? { includePdf } : {}) }),
    ...options,
    responseType: 'response',
  });
  return readExportDownload(response, `legacy-export-${new Date().toISOString().slice(0, 10)}.zip`);
};

// Digital Twin - Settings
export const getDigitalTwinSettings = (options) => request('/digital-twin/settings', options);
export const updateDigitalTwinSettings = (settings) => request('/digital-twin/settings', {
  method: 'PUT',
  body: JSON.stringify(settings)
});

// Digital Twin - Personas (M34 P7)
export const getDigitalTwinPersonas = (options) => request('/digital-twin/personas', options);
export const getActiveDigitalTwinPersona = (options) => request('/digital-twin/personas/active', options);
export const createDigitalTwinPersona = (data) => request('/digital-twin/personas', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateDigitalTwinPersona = (id, data) => request(`/digital-twin/personas/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const deleteDigitalTwinPersona = (id) => request(`/digital-twin/personas/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const setActiveDigitalTwinPersona = (personaId) => request('/digital-twin/personas/active', {
  method: 'PUT',
  body: JSON.stringify({ personaId })
});

// Digital Twin - Validation & Analysis
export const getDigitalTwinCompleteness = (options = {}) => request('/digital-twin/validate/completeness', options);
export const detectDigitalTwinContradictions = (providerId, model, options = {}) => request('/digital-twin/validate/contradictions', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});
export const generateDigitalTwinTests = (providerId, model, options = {}) => request('/digital-twin/tests/generate', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});
export const analyzeWritingSamples = (samples, providerId, model, options = {}) => request('/digital-twin/analyze-writing', {
  method: 'POST',
  body: JSON.stringify({ samples, providerId, model }),
  ...options
});
// Spoken-vs-written style comparison (M34 P5). writtenSamples is optional —
// omit it to compare the transcript against the twin's existing documents.
export const compareSpokenWrittenStyle = (payload, options = {}) => request('/digital-twin/style/spoken-written', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options
});

// Image identity source (M34 P5). Analyze a photo with a vision model to extract
// visible appearance / presentation, then optionally save it as an identity doc.
export const analyzeIdentityImage = (payload, options = {}) => request('/digital-twin/identity/image', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options
});
export const saveIdentityImageDocument = (payload, options = {}) => request('/digital-twin/identity/image/save', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options
});

// Digital Twin - List-based Enrichment
export const analyzeEnrichmentList = (category, items, providerId, model, options = {}) => request('/digital-twin/enrich/analyze-list', {
  method: 'POST',
  body: JSON.stringify({ category, items, providerId, model }),
  ...options
});
export const saveEnrichmentList = (category, content, items, options = {}) => request('/digital-twin/enrich/save-list', {
  method: 'POST',
  body: JSON.stringify({ category, content, items }),
  ...options
});
export const getEnrichmentListItems = (category, options) => request(`/digital-twin/enrich/list-items/${encodeURIComponent(category)}`, options);

// Digital Twin Traits & Confidence
export const getDigitalTwinTraits = (options) => request('/digital-twin/traits', options);
export const analyzeDigitalTwinTraits = (providerId, model, forceReanalyze = false, options = {}) => request('/digital-twin/traits/analyze', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, forceReanalyze }),
  ...options
});
export const updateDigitalTwinTraits = (updates, options = {}) => request('/digital-twin/traits', {
  method: 'PUT',
  body: JSON.stringify(updates),
  ...options
});
export const getDigitalTwinConfidence = (options) => request('/digital-twin/confidence', options);
export const calculateDigitalTwinConfidence = (providerId, model, options = {}) => request('/digital-twin/confidence/calculate', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});
export const getDigitalTwinGaps = (options) => request('/digital-twin/gaps', options);

// Digital Twin External Import
export const getDigitalTwinImportSources = (options = {}) => request('/digital-twin/import/sources', options);
export const openDigitalTwinSpotifyBrowser = (options = {}) => request('/digital-twin/import/spotify/browser/open', {
  method: 'POST',
  ...options
});
export const importDigitalTwinSpotifyBrowser = (providerId, model, options = {}) => request('/digital-twin/import/spotify/browser/import', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});
export const analyzeDigitalTwinImport = (source, data, providerId, model, options = {}) => request('/digital-twin/import/analyze', {
  method: 'POST',
  body: JSON.stringify({ source, data, providerId, model }),
  ...options
});
export const saveDigitalTwinImport = (source, suggestedDoc, options = {}) => request('/digital-twin/import/save', {
  method: 'POST',
  body: JSON.stringify({ source, suggestedDoc }),
  ...options
});

// Digital Twin - Behavioral Feedback Loop
export const submitBehavioralFeedback = (data, options = {}) => request('/digital-twin/feedback', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const getBehavioralFeedbackStats = (options) => request('/digital-twin/feedback/stats', options);
export const recalculateBehavioralFeedbackWeights = (options = {}) => request('/digital-twin/feedback/recalculate', { method: 'POST', ...options });
export const getRecentBehavioralFeedback = (contentType, limit = 20, options) => {
  const params = new URLSearchParams({ limit: String(limit) });
  if (contentType) params.set('contentType', contentType);
  return request(`/digital-twin/feedback/recent?${params}`, options);
};

// Digital Twin - Taste Questionnaire
export const getTasteProfile = (options) => request('/digital-twin/taste', options);
export const getTasteReactions = (options) => request('/digital-twin/taste/reactions', options);
export const getTasteMemory = (options) => request('/digital-twin/taste/memory', options);
export const learnTasteMemory = (choice, options) => request('/digital-twin/taste/memory/learn', { method: 'POST', body: JSON.stringify(choice), ...options });
export const addTasteEntry = (entry, options) => request('/digital-twin/taste/memory/entries', { method: 'POST', body: JSON.stringify(entry), ...options });
export const updateTasteEntry = (id, patch, options) => request(`/digital-twin/taste/memory/entries/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch), ...options });
export const deleteTasteEntry = (id, options) => request(`/digital-twin/taste/memory/entries/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export const getTasteNextQuestion = (section, options = {}) => request(`/digital-twin/taste/${encodeURIComponent(section)}/next`, options);
export const skipTasteFollowUp = (section, questionId, options = {}) => request(`/digital-twin/taste/${encodeURIComponent(section)}/skip`, {
  method: 'POST',
  body: JSON.stringify({ questionId }),
  ...options
});
export const submitTasteAnswer = (section, questionId, answer, meta = {}, options = {}) => request('/digital-twin/taste/answer', {
  method: 'POST',
  body: JSON.stringify({ section, questionId, answer, ...meta }),
  ...options
});
export const getTasteSectionResponses = (section, options) => request(`/digital-twin/taste/${encodeURIComponent(section)}/responses`, options);
export const generateTasteSummary = (providerId, model, section) => request('/digital-twin/taste/summary', {
  method: 'POST',
  body: JSON.stringify({ providerId, model, ...(section ? { section } : {}) })
});
export const getPersonalizedTasteQuestion = (section, providerId, model, options = {}) =>
  request(`/digital-twin/taste/${encodeURIComponent(section)}/personalized-question`, {
    method: 'POST',
    body: JSON.stringify({ providerId, model }),
    ...options
  });
export const resetTasteSection = (section) => request(`/digital-twin/taste/${encodeURIComponent(section)}`, {
  method: 'DELETE'
});

// Digital Twin - Autobiography
export const getAutobiographyStats = (options) => request('/digital-twin/autobiography', options);
export const getAutobiographyConfig = (options) => request('/digital-twin/autobiography/config', options);
export const updateAutobiographyConfig = (config, options = {}) => request('/digital-twin/autobiography/config', {
  method: 'PUT',
  body: JSON.stringify(config),
  ...options
});
export const getAutobiographyThemes = (options = {}) => request('/digital-twin/autobiography/themes', options);
export const getAutobiographyPrompt = (exclude, options = {}) =>
  request(`/digital-twin/autobiography/prompt${exclude ? `?${new URLSearchParams({ exclude })}` : ''}`, options);
export const getAutobiographyPromptById = (id, options) => request(`/digital-twin/autobiography/prompt/${encodeURIComponent(id)}`, options);
export const getAutobiographySuggestions = (options = {}) =>
  request('/digital-twin/autobiography/suggestions', options);
export const getAutobiographyStories = (theme = null, options = {}) =>
  request(`/digital-twin/autobiography/stories${theme ? `?${new URLSearchParams({ theme })}` : ''}`, options);
export const saveAutobiographyStory = (promptId, content, { parentStoryId, customPromptText } = {}, options = {}) =>
  request('/digital-twin/autobiography/stories', {
    method: 'POST',
    body: JSON.stringify({ promptId, content, parentStoryId, customPromptText }),
    ...options
  });
export const updateAutobiographyStory = (id, content, options = {}) => request(`/digital-twin/autobiography/stories/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify({ content }),
  ...options
});
export const deleteAutobiographyStory = (id, options = {}) => request(`/digital-twin/autobiography/stories/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options
});
// `selection` is { providerId, model } from defaultModelSelection(); empty fields fall back to the active provider.
const autobiographyModelBody = ({ providerId, model } = {}) => JSON.stringify({ providerId: providerId || undefined, model: model || undefined });
export const generateAutobiographyFollowUps = (storyId, selection, options = {}) =>
  request(`/digital-twin/autobiography/stories/${encodeURIComponent(storyId)}/follow-ups`, {
    method: 'POST',
    body: autobiographyModelBody(selection),
    ...options
  });
export const weaveAutobiographyNarrative = (storyId, selection, options = {}) =>
  request(`/digital-twin/autobiography/stories/${encodeURIComponent(storyId)}/weave`, {
    method: 'POST',
    body: autobiographyModelBody(selection),
    ...options
  });
export const evaluateAutobiographyStory = (storyId, selection, options = {}) =>
  request(`/digital-twin/autobiography/stories/${encodeURIComponent(storyId)}/evaluate`, {
    method: 'POST',
    body: autobiographyModelBody(selection),
    ...options
  });

// Digital Twin - Assessment Analyzer
export const analyzeAssessment = (content, providerId, model, options = {}) =>
  request('/digital-twin/interview/analyze', {
    method: 'POST',
    body: JSON.stringify({
      content,
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
    }),
    ...options
  });

// Digital Twin - Social Accounts
export const getSocialAccounts = (params = {}, options = {}) => {
  const qs = new URLSearchParams(params).toString();
  return request(`/digital-twin/social-accounts${qs ? `?${qs}` : ''}`, options);
};
export const getSocialAccountPlatforms = (options = {}) => request('/digital-twin/social-accounts/platforms', options);
export const getSocialAccountStats = (options) => request('/digital-twin/social-accounts/stats', options);
export const createSocialAccount = (data) => request('/digital-twin/social-accounts', {
  method: 'POST',
  body: JSON.stringify(data)
});
export const updateSocialAccount = (id, data) => request(`/digital-twin/social-accounts/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data)
});
export const deleteSocialAccount = (id) => request(`/digital-twin/social-accounts/${encodeURIComponent(id)}`, {
  method: 'DELETE'
});

// Digital Twin - Time Capsule Snapshots
export const listTimeCapsuleSnapshots = (options) => request('/digital-twin/snapshots', options);
export const createTimeCapsuleSnapshot = (label, description = '') => request('/digital-twin/snapshots', {
  method: 'POST',
  body: JSON.stringify({ label, description })
});
export const getTimeCapsuleSnapshot = (id, options) => request(`/digital-twin/snapshots/${encodeURIComponent(id)}`, options);
export const deleteTimeCapsuleSnapshot = (id) => request(`/digital-twin/snapshots/${encodeURIComponent(id)}`, {
  method: 'DELETE'
});
export const compareTimeCapsuleSnapshots = (id1, id2) => request('/digital-twin/snapshots/compare', {
  method: 'POST',
  body: JSON.stringify({ id1, id2 })
});

// Twin enrichment — observed taste + chronotype evidence (Phase 7, #2156)
export const getTwinEvidence = (options) => request('/digital-twin/twin-evidence', options);
export const recomputeTwinEvidence = (options = {}) => request('/digital-twin/twin-evidence/recompute', {
  method: 'POST',
  body: JSON.stringify({}),
  ...options
});
export const interpretTwinConsumption = (providerId, model, options = {}) => request('/digital-twin/twin-evidence/interpret', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});

// Model Personality — LLM personality self-profile testing with optional
// digital-twin alignment scoring (issue #2610).

export const runModelPersonalityTest = (data, options = {}) => request('/model-personality/run', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const getModelPersonalityHistory = (limit, options = {}) =>
  request(`/model-personality/history${limit ? `?${new URLSearchParams({ limit })}` : ''}`, options);
export const deleteModelPersonalityResult = (runId, options = {}) =>
  request(`/model-personality/history/${encodeURIComponent(runId)}`, { method: 'DELETE', ...options });
export const getModelPersonalitySettings = (options = {}) => request('/model-personality/settings', options);
export const updateModelPersonalitySettings = (data, options = {}) => request('/model-personality/settings', {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
