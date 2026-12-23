/**
 * World Builder runs (#25618): which role does each kind of run, the reviewer's
 * structured findings, and the editor's actions. Pure.
 *
 * A reviewer looks at a target and returns findings. An improve run hands
 * those findings to the editor, whose actions are limited to what PortOS can
 * carry out for that target; for a concept that is queuing new candidate maps
 * or view images on its catalog item. A concept run designs new subjects from
 * a brief and the world's style; the person saves the ones they want to the
 * catalog (#25619).
 */
import { z } from '../schema/index.js';
import { DIMENSION_MAX_M, SURFACE_MAP_TYPES, VIEW_SLOTS } from '../catalog/catalogSurfaceMaps.js';

/** Catalog record types a world can hold as concepts. */
export const WORLD_CONCEPT_TYPES = Object.freeze(['character', 'object', 'place']);

export const WORLD_ROLES = Object.freeze(['concept', 'modeler', 'assembler', 'rigger', 'animator', 'director', 'reviewer', 'editor']);

/** The role whose assigned agent runs each kind of run. */
export const ROLE_FOR_RUN_KIND = Object.freeze({
  concept: 'concept', build: 'modeler', assemble: 'assembler', rig: 'rigger',
  animate: 'animator', direct: 'director', review: 'reviewer', improve: 'editor',
});

/** The kinds a person can start today; the others arrive with their stages. */
export const STARTABLE_RUN_KINDS = Object.freeze(['concept', 'review', 'improve']);

// Runs kept on a project, newest last.
export const MAX_WORLD_RUNS = 40;
export const trimWorldRuns = (runs) => runs.slice(-MAX_WORLD_RUNS);

export const FINDING_SEVERITIES = Object.freeze(['blocker', 'major', 'minor']);
const findingSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  // What the finding is about, such as "front view" or "side depth map".
  target: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1000),
  suggestedFix: z.string().trim().max(1000),
});
export const reviewResponseSchema = z.object({
  verdict: z.enum(['pass', 'needs-work']),
  findings: z.array(findingSchema).max(30),
});

const makeMapAction = z.object({
  action: z.literal('make-map'),
  slot: z.enum(VIEW_SLOTS),
  type: z.enum(SURFACE_MAP_TYPES),
  reason: z.string().trim().max(500),
});
// A missing or poor view image, made to match the front view (the front from the cover image).
const makeViewAction = z.object({
  action: z.literal('make-view'),
  slot: z.enum(VIEW_SLOTS),
  reason: z.string().trim().max(500),
});
export const editorResponseSchema = z.object({ actions: z.array(z.discriminatedUnion('action', [makeMapAction, makeViewAction])).max(12) });

// Lenient predicates for the prompt runner's JSON extraction and schema retry.
export const isReviewResponse = (value) => reviewResponseSchema.safeParse(value).success;
export const isEditorResponse = (value) => editorResponseSchema.safeParse(value).success;

/** The reviewer findings as the editor reads them, most severe first. */
export function findingsBrief(findings) {
  const order = Object.fromEntries(FINDING_SEVERITIES.map((s, i) => [s, i]));
  return [...(findings || [])]
    .sort((a, b) => order[a.severity] - order[b.severity])
    .map((f, i) => `${i + 1}. [${f.severity}] ${f.target}: ${f.summary}${f.suggestedFix ? ` Fix: ${f.suggestedFix}` : ''}`)
    .join('\n');
}

// The concept agent's design for one new subject, before the person saves it.
const meters = z.number().finite().positive().max(DIMENSION_MAX_M);
export const MAX_CONCEPT_PROPOSALS = 4;
export const conceptProposalSchema = z.object({
  type: z.enum(WORLD_CONCEPT_TYPES),
  name: z.string().trim().min(1).max(120),
  // How it looks, written so an image model can draw it.
  description: z.string().trim().min(1).max(2000),
  dimensions: z.object({ heightM: meters.optional(), widthM: meters.optional(), depthM: meters.optional() }).optional(),
});
export const conceptResponseSchema = z.object({ concepts: z.array(conceptProposalSchema).min(1).max(MAX_CONCEPT_PROPOSALS) });
export const isConceptResponse = (value) => conceptResponseSchema.safeParse(value).success;
