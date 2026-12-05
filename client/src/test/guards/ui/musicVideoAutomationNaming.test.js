import { expect, it } from 'vitest';
import { join } from 'node:path';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';
import { trackedJsxFiles } from '../../trackedFiles.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const RETIRED_LABELS = [
  'Autopilot run',
  'Autonomous production',
  'Prepare planning draft with autopilot',
  'Resume autopilot',
  'Retry autopilot',
  'Set up autopilot',
];

it('keeps retired automation labels out of Music Video components (#10166)', () => {
  const componentFiles = trackedJsxFiles(CLIENT_ROOT)
    .filter((file) => file.startsWith('src/components/musicVideo/'));
  expect(componentFiles.length).toBeGreaterThan(0);

  const findings = [];
  for (const file of componentFiles) {
    const content = readText(join(CLIENT_ROOT, file)).toLowerCase();
    for (const retired of RETIRED_LABELS) {
      if (content.includes(retired.toLowerCase())) {
        findings.push(`${file} contains retired label "${retired}"`);
      }
    }
  }

  expect(findings).toEqual([]);
});
