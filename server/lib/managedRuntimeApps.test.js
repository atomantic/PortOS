import { describe, expect, it } from 'vitest';
import { managedRuntimeAppNames, onDemandRuntimeAppNames } from './managedRuntimeApps.js';
import { LLAMA_APP, MTPLX_APP, SLOTSTREAM_APP } from './managedDaemon.js';

describe('managed runtime table', () => {
  it('keeps the PM2 names stable (a rename would orphan a running process)', () => {
    expect(managedRuntimeAppNames()).toEqual([
      'portos-llama-server', 'portos-mtplx', 'portos-slotstream', 'portos-splash', 'portos-mkserve', 'portos-omlx', 'portos-splash-companion',
    ]);
    expect([LLAMA_APP, MTPLX_APP, SLOTSTREAM_APP]).toEqual(managedRuntimeAppNames().slice(0, 3));
  });

  it('lists the on-demand runtimes the boot dump excludes', () => {
    expect(onDemandRuntimeAppNames()).toEqual(['portos-mtplx', 'portos-slotstream', 'portos-splash', 'portos-mkserve', 'portos-omlx', 'portos-splash-companion']);
  });
});
