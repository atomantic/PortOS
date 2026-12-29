/** Managed application lifecycle and process Socket.IO contracts. */

import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { input, output, shape } from './shared.js';
import {
  appDeployCancelSchema,
  appDeployCompleteSchema,
  appDeploySchema,
  appStandardizeSchema,
  appUpdateSchema,
  detectStartSchema,
  standardizeStartSchema,
} from '../socketValidation.js';

export const APPS_SOCKET_CONTRACTS = {
  'stitch-browser:changed': output('Invalidate machine-local Stitch automation configuration and run status.', shape({})),
  'app:lane-health': {
    direction: 'server-to-client',
    summary: 'Updated lane health report or tracker failure for a managed app.',
    payloadSchema: { type: 'object', required: ['appId', 'data'], properties: { appId: { type: 'string' }, data: { type: 'object' } } },
  },
  'app:deploy': input(appDeploySchema, 'Deploy a managed app with allowlisted flags.'),
  'app:deploy:cancel': input(appDeployCancelSchema, 'Request cancellation of an active deploy. The acknowledgement reports acceptance or an error code.'),
  'app:deploy:complete': {
    direction: 'server-to-client',
    summary: 'Terminal outcome of a managed app deploy, including explicit cancellation and timeout flags.',
    payloadSchema: zodToOpenApiSchema(appDeployCompleteSchema),
  },
  'app:standardize': input(appStandardizeSchema, 'Standardize one registered app.'),
  'app:update': input(appUpdateSchema, 'Run the update lifecycle for one registered app.'),
  'detect:start': input(detectStartSchema, 'Start streamed application detection.'),
  'processes:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'PM2 snapshot for registered apps sharing a home; null means the probe failed.',
    payloadSchema: {
      type: 'object', required: ['appIds', 'defaultHome', 'processes'],
      properties: {
        appIds: { type: 'array', items: { type: 'string' } },
        defaultHome: { type: 'boolean' },
        processes: { type: ['array', 'null'], items: { type: 'object', properties: {
          name: { type: 'string' }, status: { type: 'string' }, pid: { type: 'number' },
          pm_id: { type: 'number' }, cpu: { type: 'number' }, memory: { type: 'number' },
          uptime: { type: ['number', 'null'] }, restarts: { type: 'number' }, unstableRestarts: { type: 'number' },
          restartEvidence: {
            type: 'object',
            required: ['kind', 'instanceId', 'generationStartedAt', 'startedAt'],
            properties: {
              kind: { enum: ['errored', 'crashLoop'] }, instanceId: { type: ['string', 'null'] },
              generationStartedAt: { type: ['number', 'null'] }, startedAt: { type: ['number', 'null'] }
            }
          }
        } } }
      }
    }
  }),
  'standardize:start': input(standardizeStartSchema, 'Start streamed PM2 standardization for a repository.'),
};
