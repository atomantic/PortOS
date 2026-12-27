import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { BANNED_COPY_TERMS } from '../server/lib/ui/copyGlossary.js';
import { BANNED_UI_TERMS, checkUiCopySource, isAllowlisted, runUiCopyCheck, selectUiCopyFiles } from './check-ui-copy.js';

describe('UI copy guardrail (check-ui-copy.js)', () => {
  it('derives BANNED_UI_TERMS directly from copyGlossary.BANNED_COPY_TERMS without duplication', () => {
    expect(BANNED_UI_TERMS.map((t) => t.name)).toEqual(Object.keys(BANNED_COPY_TERMS));
    for (const rule of BANNED_UI_TERMS) {
      expect(rule.pattern).toBe(BANNED_COPY_TERMS[rule.name].pattern);
      expect(rule.suggestion).toBe(BANNED_COPY_TERMS[rule.name].suggestion);
      expect(rule.replacement).toBe(BANNED_COPY_TERMS[rule.name].replacement);
    }
  });

  it('flags banned acronyms and page names that do not exist in standard JSX text and user-facing attributes', () => {
    const source = `
      export default function Example() {
        return (
          <div title="A CoS task for this failure">
            <p>Choose a TUI session or PM2 process on the cron below.</p>
            <Link to="/cos/tasks">Track it in Agent Ops</Link>
          </div>
        );
      }
    `;
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations.map((v) => v.term)).toEqual(['CoS', 'TUI', 'PM2', 'cron', 'Agent Ops']);
  });

  it('flags retired workspace and engine codenames with canonical glossary suggestions', () => {
    const source = `
      export default function Example() {
        return (
          <div>
            <h2>POST History</h2>
            <p>Set it in MeatSpace &gt; Age.</p>
            <p>Accurate: Jev only or Laya-MLX first.</p>
          </div>
        );
      }
    `;
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations.map((v) => v.term)).toEqual([
      'POST',
      'MeatSpace',
      'Jev',
      'Laya-MLX',
    ]);
    expect(violations[0].suggestion).toContain('Brain Training');
    expect(violations[1].suggestion).toContain('Health');
    expect(violations[2].suggestion).toContain('Local Classifier');
    expect(violations[3].suggestion).toContain('Fast Local Model');
  });

  it('ignores comments, imports, routes, non-copy attributes, HTTP POST literals, actionable paths, and standard technical terms', () => {
    const source = `
      import { addCosTask } from '../services/apiAgents';
      // CoS comment and PM2 / TUI / cron / POST / MeatSpace / Jev / Laya-MLX note
      /* Block comment mentioning CoS, PM2, and POST */
      const LazyMeatSpace = () => import('./pages/MeatSpace');
      const METHODS = ['GET', 'POST', 'PUT'];
      export default function Example({ reason, mode, id, engines }) {
        const isWait = reason === \`waiting for the CoS daemon\`;
        const isCron = mode === 'cron';
        const isLaya = engines?.['laya-mlx'] === 'ready';
        const run = () => fetch('/api/test', { method: 'POST' });
        const exportData = () => window.open('/api/meatspace/export/mortalloom', '_blank');
        const imgUrl = \`/data/images/\${id}.png\`;
        return (
          <div className="cron-box" data-mode="cron" data-engine="laya-mlx">
            {/* JSX comment about CoS, TUI, PM2, cron, POST, MeatSpace */}
            <Link to="/cos/tasks">View Chief of Staff tasks</Link>
            <Link to="/meatspace/age">Age</Link>
            <option value="cron">Scheduled</option>
            <p>Use POST /api/voice/public/synthesize for scripting.</p>
            <p>Drop <code>.safetensors</code> files into <code>data/loras/</code>.</p>
            <p>Configure LLM, TTS, and STT runtimes including Qwen3-TTS.</p>
          </div>
        );
      }
    `;
    expect(checkUiCopySource('client/src/components/example/Example.jsx', source)).toEqual([]);
  });

  it('allows TUI, PM2, and cron in explicitly allowlisted admin/config views, and never allows retired codenames', () => {
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'TUI')).toBe(true);
    expect(isAllowlisted('client/src/pages/ProcessesPage.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/pages/CreateApp.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/apps/tabs/ProcessesTab.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/settings/MemoryManagement.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/settings/RuntimeServersCard.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/CronSchedulePicker.jsx', 'cron')).toBe(true);

    // Retired workspace/engine codenames have no allowlist anywhere.
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'CoS')).toBe(false);
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'Agent Ops')).toBe(false);
    expect(isAllowlisted('client/src/components/meatspace/post/PostHistory.jsx', 'POST')).toBe(false);
    expect(isAllowlisted('client/src/components/meatspace/tabs/CalendarTab.jsx', 'MeatSpace')).toBe(false);
    expect(isAllowlisted('client/src/components/models/DecideTryForm.jsx', 'Jev')).toBe(false);
    expect(isAllowlisted('client/src/components/models/DecideTryForm.jsx', 'Laya-MLX')).toBe(false);

    // Consumer views outside admin/config allowlists remain checked for PM2, TUI, and cron.
    expect(isAllowlisted('client/src/components/privacy/PrivacyBrokersTab.jsx', 'cron')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/voice/VoiceLlmSection.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/musicVideo/AutopilotPanel.jsx', 'TUI')).toBe(false);
  });

  it('selects non-test client/src JS and JSX files while excluding tests and client/src/test helpers', () => {
    expect(selectUiCopyFiles([
      'client/src/pages/Dashboard.jsx',
      'client/src/hooks/useProcessSnapshot.js',
      'client/src/components/Example.JSX',
      'client/src/lib/helper.JS',
      'client/src/components/Example.test.jsx',
      'client/src/lib/helper.test.js',
      'client/src/test/a11yScanRules.js',
      'client/src/test/helpers/render.jsx',
      'client/public/sw.js',
      'server/services/cos.js',
    ])).toEqual([
      'client/src/pages/Dashboard.jsx',
      'client/src/hooks/useProcessSnapshot.js',
      'client/src/components/Example.JSX',
      'client/src/lib/helper.JS',
    ]);
  });

  it('ignores plain-JS object/array literals, spread options, quoted route keys, interpolated route templates, and CLI HTTP flags', () => {
    const source = `
      export const NAV_ROUTES = {
        '/meatspace/age': { icon: 'Clock' },
        '/meatspace/settings': { icon: 'Settings' },
      };
      export const PRESETS = [
        [64, ['upcoming-tasks', 'daily-post', 'meatspace-streak']],
      ];
      export const createItem = (id, categories, params, body, options) => {
        request('/meatspace/genome/markers/' + id, {
          ...options, method: 'POST', body: JSON.stringify(body),
        });
        request(\`/meatspace/genome/markers/\${encodeURIComponent(id)}/notes\`, { method: 'PUT' });
        request(\`/meatspace/alcohol/daily?\${params}\`, { method: 'GET' });
        request(\`/meatspace/genome/epigenetic/recommendations\${categories.length ? \`?\${new URLSearchParams({ categories: categories.join(',') })}\` : ''}\`);
        return { method: 'POST', body: JSON.stringify({ id }), ...options };
      };
      export const CLI_HINT = "gh api repos/o/r/pulls/1/requested_reviewers --method POST";
      export const MODEL_HINT = "src/models/ 3D models copied from the library (POST .../blender/models)";
    `;
    expect(checkUiCopySource('client/src/services/apiMeatspace.js', source)).toEqual([]);
  });

  it('detects banned user-facing copy in plain JS files while skipping client/src/test helpers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-copy-check-js-'));
    try {
      mkdirSync(join(dir, 'client', 'src', 'hooks'), { recursive: true });
      mkdirSync(join(dir, 'client', 'src', 'test'), { recursive: true });
      writeFileSync(
        join(dir, 'client', 'src', 'hooks', 'useBadCopy.js'),
        "export const msg = () => 'Paused from CoS agent list';\n",
      );
      writeFileSync(
        join(dir, 'client', 'src', 'hooks', 'useBadCopy.test.js'),
        "export const fixture = 'CoS test fixture';\n",
      );
      writeFileSync(
        join(dir, 'client', 'src', 'test', 'a11yScanRules.js'),
        "export const rule = 'POST MeatSpace CoS test helper';\n",
      );
      const result = runUiCopyCheck({ rootDir: dir });
      expect(result.checkedCount).toBe(1);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({
        file: 'client/src/hooks/useBadCopy.js',
        line: 1,
        term: 'CoS',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails runUiCopyCheck when a banned term is added to a standard JSX file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ui-copy-check-'));
    try {
      const file = join(dir, 'client', 'src', 'components', 'Sample.jsx');
      mkdirSync(join(dir, 'client', 'src', 'components'), { recursive: true });
      writeFileSync(file, 'export default function Sample() { return <p>Check CoS tasks</p>; }\n');
      const result = runUiCopyCheck({ rootDir: dir });
      expect(result.checkedCount).toBe(1);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({
        file: 'client/src/components/Sample.jsx',
        line: 1,
        term: 'CoS',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags banned terms in URL-bearing and comment-like backtick templates', () => {
    const source = [
      'export const docsLink = `See https://example.com/docs for CoS setup`;',
      'export const globHint = `Match /* paths */ in MeatSpace settings`;',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 1, term: 'CoS' }),
      expect.objectContaining({ line: 2, term: 'MeatSpace' }),
    ]);
  });

  it('strips comments inside ${...} expressions while scanning surrounding and nested templates', () => {
    const source = [
      'export function format(name, ok) {',
      '  const safe = `Hello ${/* CoS and PM2 comment */ name}`;',
      '  const lineComment = `Status: ${',
      '    // Agent Ops comment inside interpolation',
      '    name',
      '  } in MeatSpace`;',
      '  const nested = `Prefix: ${ok ? `Open CoS panel with } brace` : `All good`}`;',
      '  const withBraces = `Result: ${({ a: 1 }).a} for PM2`;',
      '  return [safe, lineComment, nested, withBraces];',
      '}',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 6, term: 'MeatSpace' }),
      expect.objectContaining({ line: 7, term: 'CoS' }),
      expect.objectContaining({ line: 8, term: 'PM2' }),
    ]);
  });

  it('handles escaped backticks and escaped interpolation starts inside templates', () => {
    const source = [
      'export const escapedTick = `Use \\`ticks\\` in CoS view`;',
      'export const escapedInterp = `Literal \\${MeatSpace} placeholder`;',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 1, term: 'CoS' }),
      expect.objectContaining({ line: 2, term: 'MeatSpace' }),
    ]);
  });

  it('flags multiline template literals on opening, middle, and closing lines with exact line numbers', () => {
    const source = [
      'export const message = `Opening CoS notice',
      'Middle MeatSpace details',
      'Closing PM2 summary`;',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 1, term: 'CoS' }),
      expect.objectContaining({ line: 2, term: 'MeatSpace' }),
      expect.objectContaining({ line: 3, term: 'PM2' }),
    ]);
  });

  it('guards against unclosed backticks in JSX prose and backticks inside regex literals', () => {
    const source = [
      'export function Example({ raw }) {',
      '  const re = /^["\'`]*\\s*escalate\\b/i;',
      '  // CoS comment after regex containing a backtick',
      '  return (',
      '    <div>',
      '      <p>Press ` to toggle quick input</p>',
      '      <p>{re.test(raw) ? "Check MeatSpace" : "Ready"}</p>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 7, term: 'MeatSpace' }),
    ]);
  });

  it('scans interpolated single/double-quoted strings and JSX inside single-line and multiline templates', () => {
    const source = [
      'export function render(state, mode, ok) {',
      '  const multilineStrings = `Ready ${',
      "    state ? 'CoS' : 'MeatSpace'",
      '  } now`;',
      "  const inlineStrings = `Status: ${state ? 'PM2' : 'TUI'}`;",
      '  const multilineJsx = `Header ${',
      '    <p>CoS</p>',
      '  } footer`;',
      '  const multilineStandaloneJsx = `Body ${',
      '    <p>',
      '      Check MeatSpace settings',
      '    </p>',
      '  } end`;',
      '  const inlineJsx = `Inline ${<span>Agent Ops</span>}`;',
      '  const nestedInterpolated = `Outer ${',
      '    ok ? `Inner ${',
      "      state ? 'Jev' : 'Laya-MLX'",
      "    }` : 'ok'",
      '  } done`;',
      '  const innerExclusions = `Safe ${',
      "    mode === 'CoS' ? 'Chief of Staff' : 'Health'",
      '  } and ${',
      "    <div className={`cron-box ${ok ? 'MeatSpace' : ''}`}>Ready</div>",
      '  }`;',
      '  return [multilineStrings, inlineStrings, multilineJsx, multilineStandaloneJsx, inlineJsx, nestedInterpolated, innerExclusions];',
      '}',
    ].join('\n');
    const violations = checkUiCopySource('client/src/components/example/Example.jsx', source);
    expect(violations).toEqual([
      expect.objectContaining({ line: 3, term: 'CoS' }),
      expect.objectContaining({ line: 3, term: 'MeatSpace' }),
      expect.objectContaining({ line: 5, term: 'PM2' }),
      expect.objectContaining({ line: 5, term: 'TUI' }),
      expect.objectContaining({ line: 7, term: 'CoS' }),
      expect.objectContaining({ line: 11, term: 'MeatSpace' }),
      expect.objectContaining({ line: 14, term: 'Agent Ops' }),
      expect.objectContaining({ line: 17, term: 'Jev' }),
      expect.objectContaining({ line: 17, term: 'Laya-MLX' }),
    ]);
  });

  it('ignores multiline templates inside excluded contexts without stray quote or JSX prose false positives', () => {
    const source = [
      'export function Example({ reason, id, state }) {',
      '  const isWait = reason === `waiting for',
      '    the CoS daemon',
      "    ${state ? 'CoS' : 'MeatSpace'}",
      '    "with an unmatched quote and <tag>MeatSpace</tag>`;',
      '  const lazy = () => import(`./pages/',
      "    ${state ? 'CoS' : 'MeatSpace'}`);",
      '  const route = `/meatspace/genome/markers/${',
      "    state ? 'CoS' : encodeURIComponent(id)",
      '  }/notes`;',
      '  return (',
      '    <div className={`',
      '      cron-box',
      '      meatspace-panel',
      "      ${state ? 'CoS' : 'MeatSpace'}",
      '      ${reason ? `CoS` : ""}',
      '    `}>',
      '      <span>{isWait ? route : lazy}</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');
    expect(checkUiCopySource('client/src/components/example/Example.jsx', source)).toEqual([]);
  });
});
