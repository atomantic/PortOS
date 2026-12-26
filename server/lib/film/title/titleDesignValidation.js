/** Validate a request to design, revise or preview the title over a Film shot. */
import { z } from '../../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from '../filmPrevizVocabulary.js';
import { SHOT_TEXT_LIMITS } from '../shotText.js';
import { TITLE_DESIGN_LIMITS } from './titleDesign.js';

const pick = (max) => z.string().trim().max(max).optional();
const shotId = z.string().regex(FILM_SHOT_ID_PATTERN);

export const filmTitleDesignSchema = z.object({
  shotId,
  // The words and window the design is for, saved on the shot when the run starts. An absent one is the shot's own.
  text: z.string().trim().min(1).max(SHOT_TEXT_LIMITS.textMax),
  subtitle: z.string().trim().max(SHOT_TEXT_LIMITS.textMax).optional(),
  startSec: z.number().min(0).max(SHOT_TEXT_LIMITS.startMax).optional(),
  endSec: z.number().positive().max(SHOT_TEXT_LIMITS.startMax + SHOT_TEXT_LIMITS.windowMin).nullable().optional(),
  // The direction for the whole design, and (for a revision of the one showing) the change to make to it.
  brief: z.string().trim().max(TITLE_DESIGN_LIMITS.briefMax).default(''),
  note: z.string().trim().max(TITLE_DESIGN_LIMITS.noteMax).default(''),
  // The page's default model; empty means the active provider's own.
  providerId: pick(200), model: pick(200), effort: pick(40),
}).strict();

export const filmTitleShotSchema = z.object({ shotId }).strict();
