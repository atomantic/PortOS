/** Music Video HTTP operation contracts; request schemas come from the routes' own validation. */

import { cancelOperation, notFound, operationStatus, summarized, validationFailure } from './shared.js';

const projectNotFound = notFound('Music video project not found');

export const MUSIC_VIDEO_API_CONTRACTS = {
  '/api/music-video': {
    get: summarized('List music video projects', 'Project cards; summary=1 or paging keys return a bounded page with nextCursor', {
      errors: validationFailure('Invalid list query'),
    }),
    post: summarized('Create a music video project', 'The created project', { status: 201, errors: validationFailure('Invalid project') }),
  },
  '/api/music-video/:id': {
    get: summarized('Read a music video project',
      'The project with any active publish-kit, DCP or MIDI job. A take its shot does not use has promptOmitted instead of its prompt: read it at /api/music-video/:id/scenes/:sceneId/takes, or every prompt with view=full', {
        errors: { ...validationFailure('Invalid view'), ...projectNotFound },
      }),
    patch: summarized('Update a music video project', 'The saved project, or the edit result with edit=1', {
      errors: {
        ...validationFailure('Invalid update'),
        ...projectNotFound,
        422: { description: "The pinned render is not in this machine's video history", 'x-portos-error-codes': ['MUSIC_VIDEO_RENDER_NOT_FOUND'] },
      },
    }),
    delete: summarized('Delete an archived music video project', 'Deletion confirmation'),
  },
  '/api/music-video/:id/scenes/:sceneId/takes': {
    get: summarized("Read a shot's takes", 'Every take of the shot in full, each with the prompt it was made from', { errors: notFound('Project or shot not found') }),
  },
  '/api/music-video/:id/research': operationStatus(
    'List active Music Video photo research runs',
    'Active runs with their IDs, scene or cameo targets, and status.',
  ),
  '/api/music-video/:id/research/cancel': cancelOperation(
    'Cancel Music Video photo research',
    'Pass a run ID when multiple project runs are active. Files already imported remain in the gallery.',
    { description: 'Choose a run or allow the current save to finish', 'x-portos-error-codes': ['RESEARCH_RUN_REQUIRED', 'ALREADY_TERMINAL'] },
  ),
};
