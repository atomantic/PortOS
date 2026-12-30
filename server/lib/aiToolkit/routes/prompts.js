/** Build AI Toolkit routes for prompt stages, previews, and variables. */

import {
  promptPreviewBodySchema,
  promptStageUpdateBodySchema,
  promptVariableCreateBodySchema,
  promptVariableUpdateBodySchema,
  validate
} from '../validation.js';

export function createPromptsRoutes(promptsService, { Router, asyncHandler, ServerError }) {
  const router = Router();

  const parseBody = (schema, body, label) => {
    const result = validate(schema, body);
    if (!result.success) {
      throw new ServerError(`Invalid ${label}`, { status: 400, code: 'VALIDATION_ERROR', context: { details: result.errors } });
    }
    return result.data;
  };

  const rethrowPromptError = (error) => {
    if (error.code === 'PROMPT_STAGE_NOT_FOUND' || error.code === 'PROMPT_TEMPLATE_NOT_FOUND') {
      throw new ServerError(error.message, { status: 404, code: 'NOT_FOUND' });
    }
    throw error;
  };

  router.get('/stages', asyncHandler(async (req, res) => {
    const stages = promptsService.getStages();
    res.json(stages);
  }));

  router.get('/stages/:name', asyncHandler(async (req, res) => {
    const stage = promptsService.getStage(req.params.name);

    if (!stage) {
      throw new ServerError('Stage not found', { status: 404 });
    }

    const template = await promptsService.getStageTemplate(req.params.name);
    res.json({ ...stage, template });
  }));

  router.put('/stages/:name', asyncHandler(async (req, res) => {
    const { config, template } = parseBody(promptStageUpdateBodySchema, req.body, 'stage data');

    if (config && template) {
      await promptsService.updateStageConfig(req.params.name, config, template).catch(rethrowPromptError);
    } else if (config) {
      await promptsService.updateStageConfig(req.params.name, config).catch(rethrowPromptError);
    } else if (template) {
      await promptsService.updateStageTemplate(req.params.name, template).catch(rethrowPromptError);
    }

    const updated = promptsService.getStage(req.params.name);
    const updatedTemplate = await promptsService.getStageTemplate(req.params.name);

    res.json({ ...updated, template: updatedTemplate });
  }));

  router.post('/stages/:name/preview', asyncHandler(async (req, res) => {
    const testData = parseBody(promptPreviewBodySchema, req.body, 'preview data');
    const preview = await promptsService.previewPrompt(req.params.name, testData).catch(rethrowPromptError);
    res.json({ preview });
  }));

  router.get('/variables', asyncHandler(async (req, res) => {
    const variables = promptsService.getVariables();
    res.json(variables);
  }));

  router.get('/variables/:key', asyncHandler(async (req, res) => {
    const variable = promptsService.getVariable(req.params.key);

    if (!variable) {
      throw new ServerError('Variable not found', { status: 404 });
    }

    res.json(variable);
  }));

  router.post('/variables', asyncHandler(async (req, res) => {
    const { key, ...data } = parseBody(promptVariableCreateBodySchema, req.body, 'variable data');

    await promptsService.createVariable(key, data).catch((error) => {
      if (error.code === 'PROMPT_VARIABLE_EXISTS') {
        throw new ServerError(error.message, { status: 409, code: 'CONFLICT' });
      }
      throw error;
    });
    const created = promptsService.getVariable(key);
    res.status(201).json(created);
  }));

  router.put('/variables/:key', asyncHandler(async (req, res) => {
    await promptsService.updateVariable(req.params.key, parseBody(promptVariableUpdateBodySchema, req.body, 'variable data'));
    const updated = promptsService.getVariable(req.params.key);
    res.json(updated);
  }));

  router.delete('/variables/:key', asyncHandler(async (req, res) => {
    await promptsService.deleteVariable(req.params.key);
    res.status(204).send();
  }));

  return router;
}
