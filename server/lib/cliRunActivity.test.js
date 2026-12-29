import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activityAdvanced, parseProcessTree, sampleCliActivity } from './cliRunActivity.js';

const table = [
  '10 1 0:01.00',
  '20 10 0:00.10',
  '21 20 0:02.00',
  '99 1 9:00.00',
].join('\n');

describe('cli run activity', () => {
  it('includes the process and its descendants, not unrelated pids', () => {
    expect(parseProcessTree(table, 10)).toBe('3:0:01.00,0:00.10,0:02.00');
    expect(parseProcessTree(table, 404)).toBeNull();
  });

  it('preserves traversal order and first-match semantics across multi-branch process trees', () => {
    const multiBranch = [
      'header line ignored',
      '100 1 0:01.00',
      '101 100 0:00.10',
      '102 100 0:00.20',
      '103 102 0:00.30',
      '101 100 9:99.99',
      '200 1 5:00.00',
    ].join('\n');
    expect(parseProcessTree(multiBranch, 100)).toBe('4:0:01.00,0:00.10,0:00.20,0:00.30');
    expect(parseProcessTree('', 100)).toBeNull();
  });

  it('computes accurate count:newest workspace stamps under bounded concurrency while respecting exclusions and depth limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-run-activity-'));
    try {
      await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
      await mkdir(join(root, '.git'), { recursive: true });
      await mkdir(join(root, '.hidden-dir'), { recursive: true });
      await mkdir(join(root, 'dist'), { recursive: true });
      await mkdir(join(root, 'd1', 'd2', 'd3', 'd4', 'd5'), { recursive: true });

      // Ignored files: skipped dirs, hidden files/dirs, and depth > 4.
      await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'skip');
      await writeFile(join(root, '.git', 'HEAD'), 'skip');
      await writeFile(join(root, '.hidden-file'), 'skip');
      await writeFile(join(root, '.hidden-dir', 'inside.txt'), 'skip');
      await writeFile(join(root, 'd1', 'd2', 'd3', 'd4', 'd5', 'too-deep.txt'), 'skip');

      // Included files: exceed STAT_CONCURRENCY (24) to exercise the bounded worker queue.
      const includedPaths = [];
      for (let i = 0; i < 30; i++) {
        const p = join(root, `file-${i}.txt`);
        await writeFile(p, `content-${i}`);
        includedPaths.push(p);
      }
      const distFile = join(root, 'dist', 'bundle.js');
      const depth4File = join(root, 'd1', 'd2', 'd3', 'd4', 'at-limit.txt');
      await writeFile(distFile, 'built');
      await writeFile(depth4File, 'depth4');
      includedPaths.push(distFile, depth4File);

      let expectedNewest = 0;
      for (const p of includedPaths) {
        const info = await stat(p);
        if (info.mtimeMs > expectedNewest) expectedNewest = info.mtimeMs;
      }

      const sample = await sampleCliActivity(0, root);
      expect(sample).toEqual({
        cpu: null,
        files: `${includedPaths.length}:${expectedNewest}`,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('treats a changed tree, a changed workspace, or an unreadable probe as progress, and a flat sample as idle', () => {
    const quiet = { cpu: '1:0:01.00', files: '0:0' };
    expect(activityAdvanced(null, quiet)).toBe(false);
    expect(activityAdvanced(quiet, quiet)).toBe(false);
    expect(activityAdvanced(quiet, { cpu: '2:0:01.00,0:01.00', files: '0:0' })).toBe(true);
    expect(activityAdvanced(quiet, { cpu: '1:0:01.00', files: '1:10' })).toBe(true);
    expect(activityAdvanced(quiet, { cpu: null, files: '0:0' })).toBe(true);
  });
});
