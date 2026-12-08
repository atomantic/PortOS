import { describe, expect, it } from 'vitest';
import { activityAdvanced, parseProcessTree } from './cliRunActivity.js';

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

  it('treats a changed tree, a changed workspace, or an unreadable probe as progress, and a flat sample as idle', () => {
    const quiet = { cpu: '1:0:01.00', files: '0:0' };
    expect(activityAdvanced(null, quiet)).toBe(false);
    expect(activityAdvanced(quiet, quiet)).toBe(false);
    expect(activityAdvanced(quiet, { cpu: '2:0:01.00,0:01.00', files: '0:0' })).toBe(true);
    expect(activityAdvanced(quiet, { cpu: '1:0:01.00', files: '1:10' })).toBe(true);
    expect(activityAdvanced(quiet, { cpu: null, files: '0:0' })).toBe(true);
  });
});
