import { Router } from '../lib/http/index.js';
import { forceQuerySchema } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  SYSTEM_STAGE_KEYS,
  isProtectedStage,
  isSystemStage,
  stageReferencedBy,
  systemStageUsedBy
} from '../lib/promptSystemStages.js';
import {
  promptStageNameSchema, promptVariableKeySchema, promptStageCreateBodySchema, promptStageUpdateBodySchema,
  promptVariableCreateBodySchema, promptVariableUpdateBodySchema,
  promptPreviewBodySchema
} from '../lib/promptValidation.js';
import { previewPrompt } from '../services/promptService.js';

const PROMPT_ERROR_RESPONSES = {
  PROMPT_VARIABLE_EXISTS: { status: 409, code: 'CONFLICT' },
  PROMPT_STAGE_EXISTS: { status: 409, code: 'CONFLICT' },
  PROMPT_STAGE_NOT_FOUND: { status: 404, code: 'NOT_FOUND' },
  PROMPT_TEMPLATE_NOT_FOUND: { status: 404, code: 'NOT_FOUND' },
  PROMPT_PARTIAL_INVALID: { status: 422, code: 'PROMPT_PARTIAL_INVALID' }
};

// The service re-checks inside its write queue, so a request that passed the
// route's pre-check can still lose a race.
function rethrowPromptError(error) {
  const response = PROMPT_ERROR_RESPONSES[error.code];
  if (response) throw new ServerError(error.message, response);
  throw error;
}

/**
 * Create PortOS-specific prompts routes
 * Wraps toolkit routes to match PortOS API contract
 */
export function createPortOSPromptsRoutes(aiToolkit) {
  const router = Router();
  const promptsService = aiToolkit.services.prompts;

  // Stage names and variable keys are joined into file paths by the toolkit;
  // Express decodes %2F in params, so reject anything but a single safe segment.
  router.param('stage', (req, res, next, value) => {
    validateRequest(promptStageNameSchema, value);
    next();
  });
  router.param('key', (req, res, next, value) => {
    validateRequest(promptVariableKeySchema, value);
    next();
  });

  // GET /api/prompts - List all stages (wrapped in {stages: ...}) plus the
  // system-stage key list, so the Prompt Manager badges/filters them off the
  // server's own table instead of a client-side mirror that can drift (#3314).
  router.get('/', asyncHandler(async (req, res) => {
    const stages = promptsService.getStages();
    res.json({ stages, systemStages: SYSTEM_STAGE_KEYS });
  }));

  // GET /api/prompts/variables - List all variables (wrapped in {variables: ...})
  router.get('/variables', asyncHandler(async (req, res) => {
    const variables = promptsService.getVariables();
    res.json({ variables });
  }));

  // POST /api/prompts/variables - Create a variable
  router.post('/variables', asyncHandler(async (req, res) => {
    const { key, name, category, content } = validateRequest(promptVariableCreateBodySchema, req.body);
    await promptsService.createVariable(key, { name, category, content }).catch(rethrowPromptError);
    res.json({ success: true, key });
  }));

  // PUT /api/prompts/variables/:key - Update a variable
  router.put('/variables/:key', asyncHandler(async (req, res) => {
    if (!promptsService.getVariable(req.params.key)) {
      throw new ServerError('Variable not found', { status: 404 });
    }
    const { name, category, content } = validateRequest(promptVariableUpdateBodySchema, req.body);
    const result = await promptsService.updateVariable(req.params.key, { name, category, content }, { existingOnly: true });
    if (result === false) throw new ServerError('Variable not found', { status: 404 });
    res.json({ success: true });
  }));

  // DELETE /api/prompts/variables/:key - Delete a variable
  router.delete('/variables/:key', asyncHandler(async (req, res) => {
    await promptsService.deleteVariable(req.params.key);
    res.json({ success: true });
  }));

  // === Stage Routes (wildcard - must be after specific paths) ===

  // GET /api/prompts/:stage - Get stage with template
  router.get('/:stage', asyncHandler(async (req, res) => {
    const stage = promptsService.getStage(req.params.stage);
    if (!stage) {
      throw new ServerError('Stage not found', { status: 404, code: 'NOT_FOUND' });
    }
    const template = await promptsService.getStageTemplate(req.params.stage);
    res.json({ ...stage, template });
  }));

  // POST /api/prompts - Create a new stage
  router.post('/', asyncHandler(async (req, res) => {
    const { stageName, name, description, model, returnsJson, variables, template } = validateRequest(promptStageCreateBodySchema, req.body);
    if (promptsService.getStage(stageName)) {
      throw new ServerError(`Stage ${stageName} already exists`, { status: 409, code: 'CONFLICT' });
    }
    const config = { name, description, model, returnsJson, variables };
    await promptsService.createStage(stageName, config, template).catch(rethrowPromptError);
    res.json({ success: true, stageName });
  }));

  // PUT /api/prompts/:stage - Update stage config and/or template.
  // Validate the config slice so a client sending `timeout: "abc"` 400s
  // rather than persisting garbage that the runner would silently ignore.
  // The schema strips unknown keys, so a body of only-unknown-keys parses
  // to `{}` — skip the disk write in that case to avoid an atomicWrite
  // churn on stage-config.json (the toolkit rewrites the entire file).
  router.put('/:stage', asyncHandler(async (req, res) => {
    if (!promptsService.getStage(req.params.stage)) {
      throw new ServerError('Stage not found', { status: 404, code: 'NOT_FOUND' });
    }
    const { template, ...config } = validateRequest(promptStageUpdateBodySchema, req.body ?? {});

    if (Object.keys(config).length > 0) {
      await promptsService.updateStageConfig(req.params.stage, config).catch(rethrowPromptError);
    }
    if (template !== undefined) {
      await promptsService.updateStageTemplate(req.params.stage, template).catch(rethrowPromptError);
    }
    res.json({ success: true });
  }));

  // GET /api/prompts/:stage/usage - Check if stage is in use.
  //
  // `isSystemStage` stays the CURATED answer so the UI's SYSTEM copy/badge
  // stays accurate, while `canDelete` reflects the WIDER protected set — a
  // pipeline stage nothing badges is still undeletable because source names it
  // (#3335). `referencedBy` is what the delete-confirm dialog lists.
  router.get('/:stage/usage', asyncHandler(async (req, res) => {
    const stageName = req.params.stage;
    const isSystem = isSystemStage(stageName);
    const referencedBy = stageReferencedBy(stageName);
    const isProtected = isProtectedStage(stageName);

    res.json({
      isSystemStage: isSystem,
      usedBy: systemStageUsedBy(stageName),
      referencedBy,
      canDelete: !isProtected,
      warning: isProtected
        ? (isSystem
          ? 'This is a system stage used by PortOS features. Deleting it may break functionality.'
          : `PortOS resolves this stage by name in ${referencedBy.length} source file${referencedBy.length === 1 ? '' : 's'}. Deleting it will break the feature that calls it.`)
        : null
    });
  }));

  // DELETE /api/prompts/:stage - Delete a stage
  router.delete('/:stage', asyncHandler(async (req, res) => {
    const stageName = req.params.stage;
    const { force } = validateRequest(forceQuerySchema, req.query);

    if (isProtectedStage(stageName) && force !== 'true') {
      throw new ServerError(
        'Cannot delete protected stage. PortOS resolves this stage by name. Add ?force=true to delete anyway.',
        { status: 400, code: 'SYSTEM_STAGE_PROTECTED' }
      );
    }

    if (!promptsService.getStage(stageName)) {
      throw new ServerError('Stage not found', { status: 404 });
    }
    await promptsService.deleteStage(stageName).catch(rethrowPromptError);
    res.json({ success: true });
  }));

  // POST /api/prompts/:stage/preview - Preview compiled prompt
  router.post('/:stage/preview', asyncHandler(async (req, res) => {
    if (!promptsService.getStage(req.params.stage)) {
      throw new ServerError('Stage not found', { status: 404 });
    }
    const { testData } = validateRequest(promptPreviewBodySchema, req.body ?? {});
    const preview = await previewPrompt(req.params.stage, testData).catch(rethrowPromptError);
    res.json({ preview });
  }));

  return router;
}
