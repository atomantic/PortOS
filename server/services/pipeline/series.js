/**
 * Pipeline — Series Service facade (#21780).
 *
 * A Series is the long-lived parent record for a narrative arc (comic series,
 * TV show, or both). It carries premise + arc + style notes and links to a
 * Universe (`universeId`) where canon — characters, places, objects — lives;
 * those flow into every Issue's stage prompts so issues stay visually and
 * tonally consistent.
 *
 * Persisted in PostgreSQL (`pipeline_series`; dev/test file escape hatch at
 * data/pipeline-series/{id}/index.json). Re-exports the decomposed sanitizer,
 * CRUD, field-update, and federation sync modules so existing callers need
 * zero import churn.
 */

export { assertValidSeriesId } from '../../lib/pipeline/pipelineIds.js';
export { LOGLINE_MAX, PREMISE_MAX, STYLE_NOTES_MAX } from '../../lib/universe/universeBibleLimits.js';
// Title/logo design concept — prose description injected into cover + TV
// title-screen prompts as the "logo design" cue. Generated from the universe's
// style notes on series creation; editable in the bible.
export { TITLE_LOGO_MAX } from '../../lib/story/storyArcLimits.js';
export {
  SERIES_NAME_MAX as NAME_MAX,
  FACT_REFERENCE_MAX,
  STYLE_PROMPT_OVERRIDE_MAX,
  STYLE_PROMPT_OVERRIDE_MODES,
  STYLE_PROMPT_OVERRIDE_MODE_DEFAULT,
  AUTHOR_MAX,
  AUTHOR_ID_MAX,
  UNIVERSE_ID_MAX,
  WRITERS_ROOM_WORK_ID_MAX,
  TARGET_FORMATS,
  ISSUE_COUNT_TARGET_MAX,
  MANUSCRIPT_TYPES,
  LOCKABLE_STAGES,
  ARC_LOCKABLE_FIELDS,
  AUTOPILOT_LLM_STAGE_KINDS,
} from '../../lib/pipeline/pipelineSeriesConfig.js';

export {
  AUTOPILOT_STATUSES,
  AUTOPILOT_STEP_MAX,
  AUTOPILOT_ERROR_MAX,
  AUTOPILOT_DISCARDED_MAX,
  AUTOPILOT_PAUSE_KINDS,
  sanitizeAutopilot,
} from './seriesAutopilotSanitize.js';

export {
  seriesStore,
  ERR_NOT_FOUND,
  ERR_VALIDATION,
  ERR_DUPLICATE,
  SERIES_ID_RE,
  COVER_IMAGE_MAX,
} from './seriesSanitize.js';

export {
  listSeries,
  listSeriesNames,
  listSeriesSummaries,
  getSeries,
  createSeries,
  insertSeriesWithId,
  updateSeries,
  deleteSeries,
} from './seriesCrud.js';

export {
  setArcFieldLock,
  setSeriesCoverImage,
  updateSeasonOnSeries,
} from './seriesFieldUpdates.js';

export {
  preserveAbsentAdditiveFields,
  mergeSeriesFromSync,
  listLiveIds,
  listIds,
  pruneTombstonedSeries,
} from './seriesSync.js';
