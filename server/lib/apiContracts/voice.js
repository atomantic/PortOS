/** Public voice HTTP operation contracts. */

import { voiceSynthesizeBodySchema } from '../apiContractSchemas.js';
import { TTS_ENGINE_IDS } from '../voice/engines.js';
import { voiceEnginesResponse } from './responseSchemas.js';
import { jsonBody, jsonResponse } from './shared.js';

export const VOICE_API_CONTRACTS = {
  '/api/voice/public/synthesize': {
    post: {
      summary: 'Synthesize speech',
      description: 'Convert text to spoken audio (WAV) using the selected engine and voice.',
      requestBody: jsonBody(voiceSynthesizeBodySchema),
      responses: {
        200: { description: 'WAV audio', content: { 'audio/wav': { schema: { type: 'string', format: 'binary' } } } },
        400: { description: 'Invalid payload or unknown voice', 'x-portos-error-codes': ['VALIDATION_ERROR', 'UNKNOWN_VOICE'] },
        403: { description: 'Voice API is disabled and caller lacks host control', 'x-portos-error-codes': ['HOST_CONTROL_FORBIDDEN'] },
      },
      'x-portos-tool': {
        name: 'voice.synthesize', version: 1,
        policy: { privacy: 'personal', sideEffect: 'local-compute', async: false },
      },
    },
  },
  '/api/voice/public/voices': {
    get: {
      summary: 'List voices',
      description: 'Enumerate available voices for an engine. Defaults to the active engine.',
      parameters: [{ name: 'engine', in: 'query', required: false, schema: { type: 'string', enum: [...TTS_ENGINE_IDS] } }],
      responses: { 200: { description: 'Voice list', content: { 'application/json': { schema: { type: 'object' } } } } },
      'x-portos-tool': { name: 'voice.list-voices', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
    },
  },
  '/api/voice/public/engines': {
    get: {
      summary: 'List engines',
      description: 'Discover available TTS engines and the configured default voice per engine.',
      responses: { 200: jsonResponse('Engine list, the active engine and the default voice per engine', voiceEnginesResponse) },
      'x-portos-tool': { name: 'voice.list-engines', version: 1, policy: { privacy: 'internal', sideEffect: 'read', async: false } },
    },
  },
};
