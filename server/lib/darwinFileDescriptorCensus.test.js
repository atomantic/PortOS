import { expect, it } from 'vitest';
import { resolveTestPython } from './testHelper.js';
import { execFileSync } from './childProcess.js';
import { join } from 'node:path';

const python = resolveTestPython();
it.skipIf(!python)('counts returned native fd records, not BSD metadata or allocated capacity', () => {
  const file = join(import.meta.dirname, 'darwinFileDescriptorCensus.py');
  const source = `
import ctypes, json, runpy, sys
mod = runpy.run_path(sys.argv[1])
class Libproc:
    def proc_listallpids(self, pids, size):
        pids[0], pids[1] = 10, 20
        return 2
    def proc_pidinfo(self, pid, flavor, arg, buffer, size):
        if flavor == 3:
            # BSD pbi_nfiles field is intentionally misleading, as on Darwin.
            raw = mod['BSD_INFO'].pack(*([0, 0, 0, pid] + [0]*8), b'worker', b'private-path-unused', 99, 0, 0, 0, 0, 0, 0, 0)
            ctypes.memmove(buffer, raw, len(raw))
            return len(raw)
        if buffer is None:
            return 45*8
        return (3 if pid == 10 else 17)*8
print(json.dumps(mod['census'](Libproc(), lambda: 0)))
`;
  const result = JSON.parse(execFileSync(python, ['-I', '-S', '-B', '-c', source, file], { encoding: 'utf8', timeout: 5000 }));
  expect(result).toEqual({ rows: [{ pid: 20, name: 'worker', count: 17 }, { pid: 10, name: 'worker', count: 3 }], scanned: 2, skipped: 0, partial: false });
  expect(JSON.stringify(result)).not.toContain('private-path-unused');
});
