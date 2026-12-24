import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  discoverCompositeActions,
  parseCompositeAction,
  resolveSourceLine,
} from '../../../../scripts/lib/compositeActions.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const ACTION_FILES = discoverCompositeActions(REPO_ROOT);

/**
 * Validate a composite action YAML string against PortOS structural and shell-safety rules:
 * - valid YAML within the supported subset (no silent skips)
 * - `runs.using` must be `composite`
 * - every `run:` step must declare `shell:`
 * - no `run:` block may interpolate `${{` directly
 * - every `inputs.<name>` referenced in a step must be declared in `inputs:`
 */
function validateCompositeAction(yamlText) {
  let parsed;
  try {
    parsed = parseCompositeAction(yamlText);
  } catch (error) {
    return [{
      line: error.line ?? 1,
      reason: `YAML parse error: ${error.message}`,
    }];
  }
  const violations = [];

  if (parsed.using !== 'composite') {
    violations.push({
      line: parsed.usingLine ?? 1,
      reason: `runs.using must be "composite" (got ${JSON.stringify(parsed.using)})`,
    });
  }

  for (const step of parsed.steps) {
    if (step.run) {
      if (!step.shell) {
        violations.push({
          line: step.run.startLine,
          reason: `step ${step.name ? `"${step.name}"` : `#${step.index + 1}`} has run: without shell:`,
        });
      }
      const runLines = step.run.content.split('\n');
      for (let i = 0; i < runLines.length; i += 1) {
        if (runLines[i].includes('${{')) {
          violations.push({
            line: resolveSourceLine(step.run.lineMap, step.run.startLine, i),
            reason: `step ${step.name ? `"${step.name}"` : `#${step.index + 1}`} interpolates \${{ ... }} directly inside run:; pass inputs via env:`,
          });
        }
      }
    }

    for (const ref of step.inputRefs) {
      if (!parsed.inputs.has(ref.name)) {
        violations.push({
          line: ref.line,
          reason: `step ${step.name ? `"${step.name}"` : `#${step.index + 1}`} references undeclared input "inputs.${ref.name}"`,
        });
      }
    }
  }

  return violations;
}

describe('GitHub composite action safety and schema contract', () => {
  it('enforces composite schema, explicit shell, env-bound expressions, and declared inputs across .github/actions', () => {
    expect(ACTION_FILES.length).toBeGreaterThan(0);
    for (const relPath of ACTION_FILES) {
      const yaml = readText(join(REPO_ROOT, relPath));
      expect(validateCompositeAction(yaml), relPath).toEqual([]);
    }
  });

  it('rejects non-composite actions, missing shell, direct ${{ in run:, and undeclared inputs.*', () => {
    const valid = [
      'name: Valid',
      'inputs:',
      '  shard:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Safe step',
      '      if: inputs.shard != \'\'',
      '      shell: bash',
      '      env:',
      '        SHARD: ${{ inputs.shard }}',
      '      run: |',
      '        echo "$SHARD"',
    ].join('\n');
    expect(validateCompositeAction(valid)).toEqual([]);

    const wrongUsing = [
      'name: Node action',
      'runs:',
      '  using: node20',
      '  main: index.js',
    ].join('\n');
    expect(validateCompositeAction(wrongUsing)).toEqual([
      expect.objectContaining({ line: 3, reason: expect.stringMatching(/runs\.using must be "composite"/) }),
    ]);

    const missingShell = [
      'name: Missing shell',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Run without shell',
      '      run: echo hi',
    ].join('\n');
    expect(validateCompositeAction(missingShell)).toEqual([
      expect.objectContaining({ line: 6, reason: expect.stringMatching(/without shell:/) }),
    ]);

    const directExpression = [
      'name: Unsafe interpolation',
      'inputs:',
      '  x:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Bad run',
      '      shell: bash',
      '      run: |',
      '        echo "${{ inputs.x }}"',
    ].join('\n');
    expect(validateCompositeAction(directExpression)).toEqual([
      expect.objectContaining({ line: 11, reason: expect.stringMatching(/interpolates \$\{\{/) }),
    ]);

    const undeclaredInput = [
      'name: Undeclared input',
      'inputs:',
      '  declared:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Uses ghost input',
      '      if: inputs.ghost == \'true\'',
      '      shell: bash',
      '      env:',
      '        VAL: ${{ inputs.declared }}',
      '        OTHER: ${{ inputs.missing }}',
      '      run: echo "$VAL $OTHER"',
    ].join('\n');
    expect(validateCompositeAction(undeclaredInput)).toEqual([
      expect.objectContaining({ line: 9, reason: expect.stringMatching(/inputs\.ghost/) }),
      expect.objectContaining({ line: 13, reason: expect.stringMatching(/inputs\.missing/) }),
    ]);
  });

  it('catches unsafe interpolation and schema errors in flow-style steps, detached dashes, folded/quoted scalars, and rejects unsupported YAML', () => {
    const flowStep = [
      'name: Flow step',
      'inputs:',
      '  x:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      "    - { shell: bash, run: 'echo ${{ inputs.x }}' }",
    ].join('\n');
    expect(validateCompositeAction(flowStep)).toEqual([
      expect.objectContaining({ line: 8, reason: expect.stringMatching(/interpolates \$\{\{/) }),
    ]);

    const detachedDash = [
      'name: Detached dash',
      'inputs:',
      '  x:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      '    -',
      '      name: Detached',
      '      shell: bash',
      '      run: >',
      '        echo',
      '        ${{ inputs.x }}',
    ].join('\n');
    expect(validateCompositeAction(detachedDash)).toEqual([
      expect.objectContaining({ line: 12, reason: expect.stringMatching(/interpolates \$\{\{/) }),
    ]);

    const doubleQuotedMultiline = [
      'name: Double quoted',
      'inputs:',
      '  x:',
      '    required: true',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - name: Escaped newline',
      '      shell: bash',
      '      run: "echo ok\\necho ${{ inputs.x }}"',
    ].join('\n');
    expect(validateCompositeAction(doubleQuotedMultiline)).toEqual([
      expect.objectContaining({ line: 10, reason: expect.stringMatching(/interpolates \$\{\{/) }),
    ]);

    const unsupportedAnchor = [
      'name: Anchor action',
      'runs:',
      '  using: composite',
      '  steps:',
      '    - &step { shell: bash, run: echo hi }',
    ].join('\n');
    expect(validateCompositeAction(unsupportedAnchor)).toEqual([
      expect.objectContaining({ line: 5, reason: expect.stringMatching(/YAML parse error:.*tags and anchors/) }),
    ]);
  });
});
