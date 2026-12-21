/**
 * Zod schemas for the HTML Pages bench routes: which local models and provider routes to run and the brief for each page.
 */

import { z } from './schema/index.js';
import { localLlmModelIdSchema, localLlmRuntimeSchema } from './mediaValidation.js';
import { HTML_BRIEF_MAX_CHARS, HTML_PAGES_MAX } from './htmlPageBench.js';
import {
  HTML_STORY_CHALLENGES,
  HTML_STORY_CUSTOM_ID_RE,
  HTML_STORY_CUSTOM_MAX_SEC,
  HTML_STORY_CUSTOM_MIN_SEC,
  htmlStoryIsDirector,
} from './htmlStoryBench.js';
import { EFFORT_LEVELS } from './provider/providerModels.js';

// Bounded so one request cannot queue an unbounded, hours-long sequence of generations the form never named.
export const HTML_PAGES_MAX_MODELS = 8;

const emptyToNull = (v) => (v === '' ? null : v);

// Any configured provider, model and effort: the picker's `{ providerId, model, effort }` triple. A blank model runs the provider's default.
const htmlPagesRouteSchema = z.object({
  providerId: z.string().trim().min(1).max(200),
  model: z.preprocess(emptyToNull, z.string().max(200).nullable().optional()),
  effort: z.preprocess(emptyToNull, z.enum(EFFORT_LEVELS).nullable().optional()),
  // Omitted means the server picks from the provider: local runners and gateways start restricted.
  allowTools: z.boolean().optional(),
});

const routeKey = (r) => `${r.providerId}:${r.model ?? ''}:${r.effort ?? ''}`;

export const htmlPagesRunSchema = z.object({
  models: z.array(z.object({
    backend: localLlmRuntimeSchema,
    modelId: localLlmModelIdSchema,
    allowTools: z.boolean().optional(),
  })).max(HTML_PAGES_MAX_MODELS).default([])
    .refine((models) => new Set(models.map((m) => `${m.backend}:${m.modelId}`)).size === models.length, {
      message: 'each model may appear only once',
    }),
  routes: z.array(htmlPagesRouteSchema).max(HTML_PAGES_MAX_MODELS).default([])
    .refine((routes) => new Set(routes.map(routeKey)).size === routes.length, { message: 'each provider route may appear only once' }),
  // One entry per page, sent to every model verbatim between PortOS's fixed standalone-file rules. Over-long text is refused with a count, never cut.
  // Retired challenge ids are absent here, so a stored run can still display them while a new run cannot select one.
  // A custom task id is checked against the saved tasks when the run starts.
  storyChallenge: z.string().refine((id) => HTML_STORY_CHALLENGES.some((challenge) => challenge.id === id) || HTML_STORY_CUSTOM_ID_RE.test(id), {
    message: 'not an offered story challenge or custom task id',
  }).optional(),
  pages: z.array(z.string().max(HTML_BRIEF_MAX_CHARS).refine((brief) => brief.trim().length > 0, 'a page brief cannot be blank')).min(1).max(HTML_PAGES_MAX).optional(),
}).refine(({ storyChallenge, pages }) => (storyChallenge == null ? Boolean(pages)
  : HTML_STORY_CUSTOM_ID_RE.test(storyChallenge) ? !pages || pages.length === 1
    : htmlStoryIsDirector(storyChallenge) ? !pages || pages.length === 1 : pages === undefined), {
  message: 'provide page briefs for a standard run, at most one seed for a director challenge, and no overrides for a fixed story',
  path: ['pages'],
}).refine((body) => body.models.length + body.routes.length >= 1, { message: 'pick at least one model', path: ['models'] })
  .refine((body) => body.models.length + body.routes.length <= HTML_PAGES_MAX_MODELS, { message: `at most ${HTML_PAGES_MAX_MODELS} models per run`, path: ['models'] });

// One stored page by run id and zero-based page number, for its file download and path.
export const htmlPagesRunQuerySchema = z.object({
  view: z.enum(['summary']).optional(),
});

export const htmlPagesPageParamsSchema = z.object({
  id: z.string().regex(/^htmlpages-[0-9a-f-]{36}$/, 'not an HTML pages run id'),
  index: z.coerce.number().int().min(0).max(HTML_PAGES_MAX - 1),
});

// A custom benchmark task: its title, a locked brief (`fixed`) or a seed each model directs from (`director`), and its length.
// A seed is sent as a page brief, so it keeps the page-brief cap; a locked brief may be a full timed production brief.
export const HTML_STORY_TASK_BRIEF_MAX_CHARS = 20_000;
export const htmlStoryTaskSchema = z.object({
  title: z.string().trim().min(1, 'give the task a title').max(80),
  mode: z.enum(['fixed', 'director']),
  durationSec: z.number().int().min(HTML_STORY_CUSTOM_MIN_SEC).max(HTML_STORY_CUSTOM_MAX_SEC),
  brief: z.string().refine((brief) => brief.trim().length > 0, 'the brief cannot be blank').pipe(z.string().max(HTML_STORY_TASK_BRIEF_MAX_CHARS)),
}).refine(({ mode, brief }) => mode === 'fixed' || brief.length <= HTML_BRIEF_MAX_CHARS, {
  message: `a seed the models direct from is at most ${HTML_BRIEF_MAX_CHARS} characters`,
  path: ['brief'],
});

export const htmlStoryTaskParamsSchema = z.object({
  id: z.string().regex(HTML_STORY_CUSTOM_ID_RE, 'not a custom benchmark task id'),
});
