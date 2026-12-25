import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { BANNED_COPY_TERMS } from '../server/lib/ui/copyGlossary.js';
import { BANNED_UI_TERMS, checkUiCopySource, isAllowlisted, runUiCopyCheck } from './check-ui-copy.js';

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

  it('flags retired codenames, backend acronyms, and raw /data/ paths with glossary suggestions', () => {
    const source = `
      export default function Example() {
        return (
          <div>
            <h2>POST History</h2>
            <p>Set it in MeatSpace &gt; Age.</p>
            <p>Accurate: Jev only or Laya-MLX first.</p>
            <p>LLM-maintained notes with TTS engine and STT language.</p>
            <input placeholder="my-image.png (basename in /data/images)" />
            <p>Drop files into <code>data/loras/</code>.</p>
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
      'LLM',
      'TTS',
      'STT',
      'RawDataPath',
      'RawDataPath',
    ]);
    expect(violations[0].suggestion).toContain('Brain Training');
    expect(violations[1].suggestion).toContain('Health');
    expect(violations[2].suggestion).toContain('Local Classifier');
    expect(violations[3].suggestion).toContain('Fast Local Model');
  });

  it('ignores comments, imports, routes, non-copy attributes, HTTP POST literals, asset URLs, and protocol comparisons', () => {
    const source = `
      import { addCosTask } from '../services/apiAgents';
      // CoS comment and PM2 / TUI / cron / POST / MeatSpace / Jev / Laya-MLX note
      /* Block comment mentioning CoS, LLM, TTS, STT, and /data/images */
      const LazyMeatSpace = () => import('./pages/MeatSpace');
      const METHODS = ['GET', 'POST', 'PUT'];
      export default function Example({ reason, mode, id, engines }) {
        const isWait = reason === \`waiting for the CoS daemon\`;
        const isCron = mode === 'cron';
        const isLaya = engines?.['laya-mlx'] === 'ready';
        const run = () => fetch('/api/test', { method: 'POST' });
        const exportData = () => window.open('/api/meatspace/export/mortalloom', '_blank');
        const imgUrl = \`/data/images/\${id}.png\`;
        const preview = id ? { path: \`/data/videos/\${id}.mp4\` } : null;
        return (
          <div className="cron-box" data-mode="cron" data-engine="laya-mlx">
            {/* JSX comment about CoS, TUI, PM2, cron, POST, MeatSpace, and /data/images */}
            <Link to="/cos/tasks">View Chief of Staff tasks</Link>
            <Link to="/meatspace/age">Age</Link>
            <option value="cron">Scheduled</option>
            <p>Use POST /api/voice/public/synthesize for scripting.</p>
            <p>Qwen3-TTS runtime is installed.</p>
          </div>
        );
      }
    `;
    expect(checkUiCopySource('client/src/components/example/Example.jsx', source)).toEqual([]);
  });

  it('allows TUI, PM2, and cron only in explicitly allowlisted developer/admin views, and never allows retired codenames', () => {
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'TUI')).toBe(true);
    expect(isAllowlisted('client/src/pages/ProcessesPage.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/CronSchedulePicker.jsx', 'cron')).toBe(true);

    // General UI copy still uses friendly names; technical controls may name the exact manager.
    expect(isAllowlisted('client/src/pages/CreateApp.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/apps/tabs/ProcessesTab.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/apps/tabs/OverviewTab.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/apps/editAppTabs/CommandsTab.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/MemoryManagement.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/RuntimeServersCard.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/apps/editAppTabs/PortsTlsTab.jsx', 'PM2')).toBe(true);

    // Retired codenames have no allowlist anywhere.
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'CoS')).toBe(false);
    expect(isAllowlisted('client/src/components/meatspace/post/PostHistory.jsx', 'POST')).toBe(false);
    expect(isAllowlisted('client/src/components/meatspace/tabs/CalendarTab.jsx', 'MeatSpace')).toBe(false);
    expect(isAllowlisted('client/src/components/models/DecideTryForm.jsx', 'Jev')).toBe(false);
    expect(isAllowlisted('client/src/components/models/DecideTryForm.jsx', 'Laya-MLX')).toBe(false);

    // Cleaned consumer pages are not allowlisted for LLM, TTS, STT, or RawDataPath.
    expect(isAllowlisted('client/src/pages/Wiki.jsx', 'LLM')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/voice/VoiceSpeechSection.jsx', 'TTS')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/voice/VoiceSpeechSection.jsx', 'STT')).toBe(false);
    expect(isAllowlisted('client/src/pages/CreativeDirector.jsx', 'RawDataPath')).toBe(false);
    expect(isAllowlisted('client/src/pages/MediaModels.jsx', 'RawDataPath')).toBe(false);

    expect(isAllowlisted('client/src/components/privacy/PrivacyBrokersTab.jsx', 'cron')).toBe(false);
    expect(isAllowlisted('client/src/components/settings/voice/VoiceLlmSection.jsx', 'PM2')).toBe(false);
    expect(isAllowlisted('client/src/components/musicVideo/AutopilotPanel.jsx', 'TUI')).toBe(false);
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
});
