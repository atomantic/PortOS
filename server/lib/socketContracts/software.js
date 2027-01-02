/** PortOS and companion software maintenance Socket.IO contracts. */

const softwareJobProperties = {
  event: { type: 'string', enum: ['start', 'progress', 'complete', 'error'] },
  kind: { type: 'string' },
  message: { type: 'string' },
  jobId: { type: 'string' },
  startedAt: { type: 'string', format: 'date-time' },
  sequence: { type: 'integer', minimum: 1 },
  code: { type: 'string' },
};
const softwareJobRequired = ['event', 'kind', 'message', 'jobId', 'startedAt', 'sequence'];
const softwareStepProperties = {
  step: { type: 'string' },
  status: { type: 'string' },
};
const softwareProgress = (summary, properties = {}, required = []) => ({
  direction: 'server-to-client',
  summary,
  payloadSchema: {
    type: 'object',
    required: [...softwareJobRequired, ...required],
    properties: { ...softwareJobProperties, ...properties },
  },
});
const runtimeUpdateProperties = {
  ...softwareStepProperties,
  message: { type: 'string' },
  timestamp: { type: 'integer' },
};
const runtimeJobProgress = softwareProgress('Node.js and pm2 job output.', runtimeUpdateProperties, ['step', 'status', 'timestamp']);

export const SOFTWARE_SOCKET_CONTRACTS = {
  'splash:slots:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate independently configured Splash instance status after an operation changes.',
    payloadSchema: { type: 'null' },
  },
  'software:blender': softwareProgress('Managed Blender installation output.', {
    ...softwareStepProperties, version: { type: 'string' },
  }, ['step', 'status', 'version']),
  'software:ffmpeg': softwareProgress('FFmpeg installation output.'),
  'software:supercollider': softwareProgress('SuperCollider runtime image rebuild output.'),
  'software:gh': softwareProgress('GitHub CLI installation output.'),
  'software:docker': softwareProgress('Docker install and removal output.'),
  'software:rigging': softwareProgress('Character rigging runtime install and removal output.'),
  'software:facetime': softwareProgress('FaceTime Audio helper and call-audio install and removal output.'),
  'software:homebrew': softwareProgress('Homebrew upgrade and repair output.', {
    ...softwareStepProperties, name: { type: ['string', 'null'] },
  }, ['step', 'status', 'name']),
  'ytdlp:update': softwareProgress('yt-dlp installation and update output.'),
  'portos:update:step': {
    direction: 'server-to-client',
    summary: 'PortOS self-update, Node.js and pm2 progress. Node.js and pm2 jobs include job identity and a terminal outcome.',
    payloadSchema: {
      anyOf: [runtimeJobProgress.payloadSchema, {
        type: 'object',
        required: ['step', 'status', 'message', 'timestamp'],
        properties: runtimeUpdateProperties,
        additionalProperties: false,
      }],
    },
  },
  'localLlm:progress': {
    direction: 'server-to-client',
    summary: 'Local LLM operation output. Background Ollama upgrades include job identity and a terminal outcome.',
    payloadSchema: {
      anyOf: [softwareProgress('Ollama upgrade output.').payloadSchema, {
        type: 'object',
        properties: { event: { type: 'string' }, message: { type: 'string' } },
        not: { required: ['jobId'] },
      }],
    },
  },
  'portos:auto-update:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate updater status after runtime, configuration or external git ref changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'software:auto-maintenance:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate automatic software maintenance status after runtime or configuration changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'localLlm:preference-votes:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the blind Playground vote tally after a vote is saved, undone or cleared.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'localLlm:coding-trials:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Local coding trial progress and scored fixtures for the operator.',
    payloadSchema: {
      type: 'object',
      required: ['id', 'status', 'suiteVersion', 'candidates'],
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['running', 'cancelling', 'complete', 'cancelled', 'failed'] },
        suiteVersion: { type: 'integer' },
        candidates: { type: 'array', items: { type: 'object' } },
      },
    },
  }),
  'localLlm:agent-benchmark:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'The local agent task check in progress and the last result, when a check starts or ends.',
    payloadSchema: {
      type: 'object',
      required: ['active', 'lastResult'],
      properties: {
        active: { type: ['object', 'null'], properties: {
          backend: { type: 'string' }, modelId: { type: 'string' }, cancelling: { type: 'boolean' },
        } },
        lastResult: { type: ['object', 'null'], properties: {
          backend: { type: 'string' }, modelId: { type: 'string' }, completed: { type: 'boolean' },
          elapsedMs: { type: ['number', 'null'] }, toolCalls: { type: ['integer', 'null'] },
          error: { type: ['string', 'null'] }, measuredAt: { type: 'number' },
        } },
      },
    },
  }),
  'localLlm:sweep:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Public assessment sweep snapshot after a queue state change, including cancellation and final runtime restoration.',
    payloadSchema: {
      type: 'object',
      required: ['status', 'settled', 'total', 'completed', 'results', 'cancelRequested'],
      properties: {
        status: { type: 'string', enum: ['idle', 'running', 'cancelled', 'failed', 'complete'] },
        mode: { type: ['string', 'null'], enum: ['models', 'tunings', 'benchmark', null] },
        scope: { type: ['string', 'null'] },
        target: { type: ['object', 'null'], properties: { backend: { type: 'string' }, modelId: { type: 'string' } } },
        settled: { type: 'boolean' },
        startedAt: { type: ['string', 'null'] },
        finishedAt: { type: ['string', 'null'] },
        total: { type: 'integer' },
        completed: { type: 'integer' },
        current: { type: ['object', 'null'], properties: {
          backend: { type: 'string' }, modelId: { type: 'string' },
          tuningLabel: { type: ['string', 'null'] }, startedAt: { type: 'string' },
        } },
        results: { type: 'array', items: { type: 'object', properties: {
          backend: { type: 'string' }, modelId: { type: 'string' },
          tuningLabel: { type: ['string', 'null'] }, finishedAt: { type: 'string' },
          verdict: { type: ['string', 'null'] }, error: { type: ['string', 'null'] },
          meanTokensPerSecond: { type: ['number', 'null'] }, meanCharsPerSecond: { type: ['number', 'null'] },
          meanPromptTokensPerSecond: { type: ['number', 'null'] }, meanTtftMs: { type: ['number', 'null'] },
          residentGb: { type: ['number', 'null'] },
          tokensEstimated: { type: ['boolean', 'null'] }, reasoningHidden: { type: ['boolean', 'null'] },
          tuningApplied: { type: ['boolean', 'null'] },
          tuningNotApplied: { type: ['string', 'null'] },
        } } },
        cancelRequested: { type: 'boolean' },
        error: { type: ['string', 'null'] },
        restoreError: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  }),
};
