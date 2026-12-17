// Shared fixtures for the meatspacePost.*.test.js suites (test-only helpers).

export function llmTaskResult(score, overrides = {}) {
  const responses = overrides.responses || [{ response: 'example', responseMs: 1000, llmScore: score }];
  return {
    module: 'llm-drills',
    type: 'word-association',
    responses,
    score,
    evaluation: {
      overallScore: score,
      scores: responses.map(() => ({ score, feedback: 'Validated response' })),
      summary: 'Validated response',
      provenance: {
        generator: { schemaVersion: '1', promptVersion: '1', providerId: 'provider-a', model: 'model-a' },
        scorer: { kind: 'llm', rubricVersion: '1', providerId: 'provider-a', model: 'model-a' },
      },
    },
    totalMs: 1000,
    ...overrides,
  };
}
