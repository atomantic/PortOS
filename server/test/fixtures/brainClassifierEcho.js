/**
 * A provider transcript with a fenced prompt schema echoed before the real
 * Brain classifier response. Shared by the jsonExtract contract test and the
 * Brain caller so both pin the same regression shape.
 */
const echoedSchema = {
  destination: 'people | projects | ideas | admin | memories',
  confidence: 'number',
  title: 'string',
  extracted: 'object',
};

const actual = {
  destination: 'people',
  confidence: 0.95,
  title: 'Alice',
  extracted: { name: 'Alice' },
};

export const BRAIN_CLASSIFIER_ECHO_FIXTURE = Object.freeze({
  actual: Object.freeze(actual),
  raw: `OpenAI Codex CLI v2.1.0\n[workdir, /tmp]\n\n\`\`\`json\n${JSON.stringify(echoedSchema)}\n\`\`\`\n${JSON.stringify(actual)}`,
});
