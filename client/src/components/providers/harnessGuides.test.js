import { describe, expect, it } from 'vitest';
import { SERVICE_DEFINITIONS } from '../../../../server/lib/serviceDefinitions.js';
import { HARNESS_GUIDES } from './harnessGuides.js';

describe('HARNESS_GUIDES', () => {
  it('lists every Anthropic-speaking local runtime declared in SERVICE_DEFINITIONS under Claude Code', () => {
    const anthropicLocalLabels = SERVICE_DEFINITIONS
      .filter((def) => def.family === 'local' && Boolean(def.transports?.anthropic))
      .map((def) => def.label);
    const claudeStrengths = HARNESS_GUIDES.claude.strengths.join(' ');
    expect(anthropicLocalLabels.length).toBeGreaterThan(0);
    for (const label of anthropicLocalLabels) {
      expect(claudeStrengths).toContain(label);
    }
  });
});
