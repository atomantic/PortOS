import { describe, expect, it, vi } from 'vitest';
import { mediaJobExecutionLane } from '../../lib/generationModes.js';
import { evaluateContinuityFrames } from './runAudit.js';
import { applyContinuityText } from './renderInputs.js';
import { compileContinuity } from '../../lib/continuity/continuityBindings.js';
import { continuityAdapterHandlers, continuityTools } from '../cos/tools/continuityTools.js';

const id = '8939e565-94b6-48f0-8cfa-f0df6c97cd41';
const negativeId = '453b3cab-e404-4aa2-8a82-db03e66b3a94';
const entity = {
  id, name: 'Rear tire', description: 'Keep the rear tire flat',
  dimensions: '26 inches', negatives: [{ id: negativeId, text: 'Sparks' }], referenceImages: ['rear-tire.png'],
};
const binding = { entityId: id, fromSeconds: 1, muted: false };

describe('continuity render inputs', () => {
  it('uses the same labeled text and references for display and injection and removes a muted payload', () => {
    const chips = compileContinuity({ entities: [entity], bindings: [binding] });
    const authored = { prompt: '  Drive into the shot.  ' };
    const expected = 'Rear tire (from 1s): Keep the rear tire flat\nDimensions: 26 inches\nMust be absent: Sparks';
    const result = applyContinuityText(authored, chips, ['rear-tire.png']);
    expect(result.prompt).toBe(`${authored.prompt}\n\n${expected}`);
    expect(result.promptAdditions).toEqual([
      { id: `continuity-${id}`, label: 'Continuity: Rear tire', text: expected, referenceImages: ['rear-tire.png'] },
    ]);
    expect(applyContinuityText(authored, chips).promptAdditions[0].referenceImages).toEqual([]);
    expect(applyContinuityText(authored, compileContinuity({ entities: [entity], bindings: [{ ...binding, muted: true }] }))).toBe(authored);
  });
});

describe('keyframe continuity', () => {
  const samples = () => [0, 0.5, 1, 1.5, 2].map((atSeconds, index) => ({
    filename: `frame-${index}.jpg`, atSeconds, findings: [],
  }));
  const chips = compileContinuity({ entities: [entity], bindings: [binding] });
  const response = (severity) => JSON.stringify({ findings: severity ? [
    { invariantId: negativeId, severity, note: 'Sparks near the tire', region: { x: 0.5, y: 0.5, width: 0.25, height: 0.25 } },
  ] : [] });

  it.each(['pass', 'warn', 'fail'])('publishes %s from verified frame evidence', async (verdict) => {
    const frames = samples();
    const inspect = vi.fn().mockResolvedValue(response(null)).mockResolvedValueOnce(response(verdict === 'pass' ? null : verdict));
    expect(await evaluateContinuityFrames({ frames, chips, inspect })).toBe(verdict);
    expect(inspect.mock.calls.map(([{ frame }]) => frame.atSeconds)).toEqual([1, 1.5, 2]);
    if (verdict !== 'pass') expect(frames[2].findings[0]).toMatchObject({ invariant: 'Must be absent: Sparks', invariantId: negativeId });
  });

  it('rejects unknown invariants and takes the shared local media lane', async () => {
    await expect(evaluateContinuityFrames({ frames: samples(), chips, inspect: async () =>
      response('fail').replace(negativeId, 'c8691830-2273-49e9-abf9-b6934c946cc6') })).rejects.toThrow('unknown invariant');
    expect(mediaJobExecutionLane({ kind: 'continuity-audit' })).toBe(mediaJobExecutionLane({ kind: 'video', mode: 'local' }));
    expect(mediaJobExecutionLane({ kind: 'continuity-audit' })).toBe(mediaJobExecutionLane({ kind: 'image', mode: 'local' }));
  });
});

it('exposes closed continuity tools and rejects untrusted extra arguments before reading storage', async () => {
  for (const tool of continuityTools) {
    expect(tool.policy.scopes).toEqual(['agent', 'mind', 'ui']);
    expect(tool.input_schema.additionalProperties).toBe(false);
    expect(tool.output_schema.additionalProperties).toBe(false);
    await expect(continuityAdapterHandlers[tool.name](tool, {
      kind: 'music-video', id: 'project', shotId: 'shot', rawRoute: '/api/private',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  }
});
