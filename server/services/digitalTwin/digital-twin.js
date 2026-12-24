/**
 * Digital Twin Service — barrel re-export
 *
 * Decomposed from a single god file into focused modules:
 *   digital-twin-constants.js  — ENRICHMENT_CATEGORIES, SCALE_QUESTIONS
 *   digital-twin-helpers.js    — generateId, now, ensureSoulDir, callProviderAI
 *   digital-twin-meta.js       — loadMeta, saveMeta, updateMeta, updateSettings, events
 *   digital-twin-documents.js  — getDocuments, getDocumentById, createDocument, updateDocument, deleteDocument
 *   digital-twin-testing.js    — parseTestSuite, addTestsToSuite, runTests, getTestHistory
 *   digital-twin-values-testing.js — parseValuesAlignmentSuite, runValuesAlignmentTests, getValuesAlignmentHistory
 *   digital-twin-adversarial-testing.js — parseAdversarialSuite, runAdversarialTests, getAdversarialTestHistory
 *   digital-twin-multi-turn-testing.js — parseMultiTurnSuite, runMultiTurnTests, getMultiTurnTestHistory
 *   digital-twin-run-details.js — getRunDetails
 *   digital-twin-personas.js   — getPersonas, createPersona, updatePersona, deletePersona, setActivePersona, getActivePersona
 *   digital-twin-enrichment.js — generateEnrichmentQuestion, processEnrichmentAnswer, …
 *   digital-twin-export.js     — getExportFormats, exportDigitalTwin
 *   digital-twin-context.js    — getDigitalTwinForPrompt
 *   digital-twin-analysis.js   — validateCompleteness, detectContradictions, getTraits, calculateConfidence, …
 *   digital-twin-import.js     — analyzeImportedData, saveImportAsDocument, getImportSources, analyzeAssessment
 *   digital-twin-status.js     — getDigitalTwinStatus
 */


export { digitalTwinEvents, loadMeta, updateSettings } from './digital-twin-meta.js';

export {
  getDocuments,
  getDocumentById,
  createDocument,
  updateDocument,
  deleteDocument
} from './digital-twin-documents.js';

export {
  parseTestSuite,
  addTestsToSuite,
  runTests,
  getTestHistory
} from './digital-twin-testing.js';

export {
  parseValuesAlignmentSuite,
  runValuesAlignmentTests,
  getValuesAlignmentHistory
} from './digital-twin-values-testing.js';

export {
  parseAdversarialSuite,
  runAdversarialTests,
  getAdversarialTestHistory
} from './digital-twin-adversarial-testing.js';

export {
  parseMultiTurnSuite,
  runMultiTurnTests,
  getMultiTurnTestHistory
} from './digital-twin-multi-turn-testing.js';

export { getRunDetails } from './digital-twin-run-details.js';

export {
  getPersonas,
  getPersonaById,
  createPersona,
  updatePersona,
  deletePersona,
  setActivePersona,
  getActivePersona
} from './digital-twin-personas.js';

export {
  generateEnrichmentQuestion,
  processEnrichmentAnswer,
  getEnrichmentProgress,
  analyzeEnrichmentList,
  saveEnrichmentListDocument,
  getEnrichmentListItems
} from './digital-twin-enrichment.js';

export { getExportFormats, exportDigitalTwin } from './digital-twin-export.js';

export {
  buildAvatarBio,
  polishAvatarBio,
} from './digital-twin-avatar-bio.js';

export { getDigitalTwinForPrompt } from './digital-twin-context.js';

export { getDigitalTwinStatus } from './digital-twin-status.js';

export {
  validateCompleteness,
  detectContradictions,
  generateDynamicTests,
  analyzeWritingSamples,
  getTraits,
  updateTraits,
  analyzeTraits,
  getConfidence,
  calculateConfidence,
  refreshLocalConfidence,
  getGapRecommendations
} from './digital-twin-analysis.js';

export {
  compareSpokenWrittenStyle,
} from './digital-twin-style-comparison.js';

export {
  analyzeIdentityImage,
  saveIdentityImageDocument,
} from './digital-twin-image-identity.js';

export {
  analyzeImportedData,
  saveImportAsDocument,
  getImportSources,
  analyzeAssessment
} from './digital-twin-import.js';
