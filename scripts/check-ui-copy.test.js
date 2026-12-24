import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { checkUiCopySource, isAllowlisted, runUiCopyCheck } from './check-ui-copy.js';

describe('UI copy guardrail (check-ui-copy.js)', () => {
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

  it('ignores comments, imports, routes, non-copy attributes, and protocol comparisons', () => {
    const source = `
      import { addCosTask } from '../services/apiAgents';
      // CoS comment and PM2 / TUI / cron note
      /* Block comment mentioning CoS and cron */
      export default function Example({ reason, mode }) {
        const isWait = reason === \`waiting for the CoS daemon\`;
        const isCron = mode === 'cron';
        return (
          <div className="cron-box" data-mode="cron">
            {/* JSX comment about CoS, TUI, PM2, and cron */}
            <Link to="/cos/tasks">View Chief of Staff tasks</Link>
            <option value="cron">Scheduled</option>
          </div>
        );
      }
    `;
    expect(checkUiCopySource('client/src/components/example/Example.jsx', source)).toEqual([]);
  });

  it('allows TUI, PM2, and cron only in explicitly allowlisted developer/admin views, and never allows CoS', () => {
    expect(isAllowlisted('client/src/pages/Shell.jsx', 'TUI')).toBe(true);
    expect(isAllowlisted('client/src/pages/ProcessesPage.jsx', 'PM2')).toBe(true);
    expect(isAllowlisted('client/src/components/CronSchedulePicker.jsx', 'cron')).toBe(true);

    expect(isAllowlisted('client/src/pages/Shell.jsx', 'CoS')).toBe(false);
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
