import { describe, expect, it, vi } from 'vitest';
import { parseDarwinFileTable, parseLinuxFileTable, readFileDescriptorPressure, unavailableFileTable } from './fileDescriptorPressure.js';

describe('native file-table pressure', () => {
  it('parses Darwin counters and applies exact pressure thresholds', () => {
    expect(parseDarwinFileTable('70558\n491520\n')).toMatchObject({ used: '70558', limit: '491520', severity: 'normal' });
    expect(parseDarwinFileTable('74\n100')).toMatchObject({ severity: 'normal', usagePercent: 74 });
    expect(parseDarwinFileTable('75\n100')).toMatchObject({ severity: 'warning' });
    expect(parseDarwinFileTable('90\n100')).toMatchObject({ severity: 'critical' });
    expect(parseDarwinFileTable('101\n100')).toMatchObject({ severity: 'critical', usagePercent: 101 });
  });
  it('subtracts Linux allocated-but-unused handles and preserves LONG_MAX exactly', () => {
    expect(parseLinuxFileTable('90\t20\t100\n')).toMatchObject({ used: '70', limit: '100', severity: 'normal' });
    expect(parseLinuxFileTable('100000\t0\t9223372036854775807\n')).toMatchObject({ used: '100000', limit: '9223372036854775807', severity: 'normal' });
    expect(() => parseLinuxFileTable('5 6 100')).toThrow();
    expect(() => parseLinuxFileTable('5 0 0')).toThrow();
    expect(() => parseDarwinFileTable('N/A 100')).toThrow();
  });
  it('uses fixed read-only probes and distinguishes ENFILE and EMFILE', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: '75\n100' });
    expect(await readFileDescriptorPressure({ platform: 'darwin', run })).toMatchObject({ severity: 'warning' });
    expect(run).toHaveBeenCalledExactlyOnceWith('/usr/sbin/sysctl', ['-n', 'kern.num_files', 'kern.maxfiles'], expect.objectContaining({ timeout: 1500 }));
    const read = vi.fn().mockResolvedValue('30 0 100');
    expect(await readFileDescriptorPressure({ platform: 'linux', read })).toMatchObject({ used: '30' });
    expect(read).toHaveBeenCalledWith('/proc/sys/fs/file-nr', expect.objectContaining({ encoding: 'utf8' }));
    run.mockRejectedValue(Object.assign(new Error('too many files'), { code: 'ENFILE' }));
    expect(await readFileDescriptorPressure({ platform: 'darwin', run })).toEqual(unavailableFileTable('system-file-table-exhausted'));
    read.mockRejectedValue(Object.assign(new Error('too many files'), { code: 'EMFILE' }));
    expect(await readFileDescriptorPressure({ platform: 'linux', read })).toEqual(unavailableFileTable('process-file-limit-exhausted'));
    expect(await readFileDescriptorPressure({ platform: 'win32', run, read })).toEqual(unavailableFileTable('unsupported'));
  });
});
