/**
 * Taste questionnaire — profile status, section definitions, per-section
 * question/answer flow, summaries, personalized follow-ups, and section reset.
 *
 * The parameterized routes are two-segment (`/taste/:section/...`) and
 * `/taste/answer` / `/taste/summary` are POST-only — so no route shadows another.
 */

import { Router } from '../../lib/http/index.js';
import * as tasteService from '../../services/taste-questionnaire.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { readTasteReactions } from '../../services/digitalTwin/tasteReactions.js';
import * as tasteMemory from '../../services/digitalTwin/tasteMemory.js';
import { memoryEntryInputSchema, memoryEntryPatchSchema } from '../../lib/digitalTwin/tasteMemory.js';
import {
  tasteLearnInputSchema,
  tasteReactionsQuerySchema,
  tasteAnswerInputSchema,
  tasteSkipInputSchema,
  tasteSummaryInputSchema,
  tasteSectionEnum,
  tastePersonalizedQuestionInputSchema,
} from '../../lib/digitalTwinValidation.js';

const router = Router();

/**
 * GET /api/digital-twin/taste
 * Get taste profile status and progress
 */
router.get('/taste', asyncHandler(async (req, res) => {
  const profile = await tasteService.getTasteProfile();
  res.json(profile);
}));

/**
 * GET /api/digital-twin/taste/reactions
 * What the user's ratings, boards, picks and release notes say, newest first. No model call.
 */
router.get('/taste/reactions', asyncHandler(async (req, res) => {
  res.json(await readTasteReactions(validateRequest(tasteReactionsQuerySchema, req.query)));
}));

/**
 * GET /api/digital-twin/taste/memory
 * What the user likes and avoids, the open questions, and the last learning run on this machine.
 */
router.get('/taste/memory', asyncHandler(async (req, res) => {
  res.json(await tasteMemory.getTasteMemory());
}));

/**
 * POST /api/digital-twin/taste/memory/learn
 * Start one learning run. It makes a model call when there are enough new reactions.
 */
router.post('/taste/memory/learn', asyncHandler(async (req, res) => {
  res.status(202).json(await tasteMemory.startLearning(validateRequest(tasteLearnInputSchema, req.body ?? {})));
}));

/** POST /api/digital-twin/taste/memory/entries - add a like or a dislike by hand. */
router.post('/taste/memory/entries', asyncHandler(async (req, res) => {
  res.status(201).json(await tasteMemory.addTasteEntry(validateRequest(memoryEntryInputSchema, req.body)));
}));

/** PATCH /api/digital-twin/taste/memory/entries/:id - edit or pin an entry, or answer a question. */
router.patch('/taste/memory/entries/:id', asyncHandler(async (req, res) => {
  res.json(await tasteMemory.updateTasteEntry(req.params.id, validateRequest(memoryEntryPatchSchema, req.body)));
}));

/** DELETE /api/digital-twin/taste/memory/entries/:id - remove an entry on every machine. */
router.delete('/taste/memory/entries/:id', asyncHandler(async (req, res) => {
  await tasteMemory.deleteTasteEntry(req.params.id);
  res.status(204).end();
}));

/**
 * GET /api/digital-twin/taste/:section/next
 * Get the next question for a taste section
 */
router.get('/taste/:section/next', asyncHandler(async (req, res) => {
  const parsed = tasteSectionEnum.safeParse(req.params.section);
  if (!parsed.success) {
    throw new ServerError(`Invalid taste section: ${req.params.section}`, {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  const question = await tasteService.getNextQuestion(parsed.data);
  res.json(question);
}));

/**
 * POST /api/digital-twin/taste/:section/skip
 * Skip the current triggered follow-up
 */
router.post('/taste/:section/skip', asyncHandler(async (req, res) => {
  const parsed = tasteSectionEnum.safeParse(req.params.section);
  if (!parsed.success) {
    throw new ServerError(`Invalid taste section: ${req.params.section}`, {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  const { questionId } = validateRequest(tasteSkipInputSchema, req.body);
  res.json(await tasteService.skipFollowUp(parsed.data, questionId));
}));

/**
 * POST /api/digital-twin/taste/answer
 * Submit an answer for a taste question
 */
router.post('/taste/answer', asyncHandler(async (req, res) => {
  const { section, questionId, answer, source, generatedQuestion, identityContextUsed } = validateRequest(tasteAnswerInputSchema, req.body);
  const result = await tasteService.submitAnswer(section, questionId, answer, { source, generatedQuestion, identityContextUsed });
  res.json(result);
}));

/**
 * GET /api/digital-twin/taste/:section/responses
 * Get all responses for a taste section
 */
router.get('/taste/:section/responses', asyncHandler(async (req, res) => {
  const parsed = tasteSectionEnum.safeParse(req.params.section);
  if (!parsed.success) {
    throw new ServerError(`Invalid taste section: ${req.params.section}`, {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  const responses = await tasteService.getSectionResponses(parsed.data);
  res.json(responses);
}));

/**
 * POST /api/digital-twin/taste/summary
 * Generate a taste profile summary (section or overall)
 */
router.post('/taste/summary', asyncHandler(async (req, res) => {
  const { section, providerId, model } = validateRequest(tasteSummaryInputSchema, req.body);

  const result = section
    ? await tasteService.generateSectionSummary(section, providerId, model)
    : await tasteService.generateOverallSummary(providerId, model);

  res.json(result);
}));

/**
 * POST /api/digital-twin/taste/:section/personalized-question
 * Generate a personalized follow-up question using identity context
 */
router.post('/taste/:section/personalized-question', asyncHandler(async (req, res) => {
  const parsed = tasteSectionEnum.safeParse(req.params.section);
  if (!parsed.success) {
    throw new ServerError(`Invalid taste section: ${req.params.section}`, {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  const { providerId, model } = validateRequest(tastePersonalizedQuestionInputSchema, req.body);
  // `{ question, reason }` — a provider failure throws (502 AI_PROVIDER_ERROR) and
  // bubbles to the error middleware, so a 200 here always means "we asked, and this
  // is the answer": either a question, or a `reason` naming what was missing.
  const result = await tasteService.generatePersonalizedTasteQuestion(parsed.data, providerId, model);
  res.json(result);
}));

/**
 * DELETE /api/digital-twin/taste/:section
 * Reset a taste section
 */
router.delete('/taste/:section', asyncHandler(async (req, res) => {
  const parsed = tasteSectionEnum.safeParse(req.params.section);
  if (!parsed.success) {
    throw new ServerError(`Invalid taste section: ${req.params.section}`, {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  const result = await tasteService.resetSection(parsed.data);
  res.json(result);
}));

export default router;
