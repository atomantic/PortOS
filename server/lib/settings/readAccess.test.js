import { describe, expect, it } from 'vitest';
import { SETTINGS_READ_ACCESS } from './readAccess.js';
import { SETTINGS_SLICE_VALIDATORS, settingsSlicePartialSchemas } from '../settingsSlices.js';

describe('SETTINGS_READ_ACCESS', () => {
  it('declares who may read every settings key a client can write', () => {
    const roots = [...SETTINGS_SLICE_VALIDATORS.map(([path]) => path), ...Object.keys(settingsSlicePartialSchemas)]
      .map((path) => path.split('.')[0]);
    const undeclared = [...new Set(roots)].filter((key) => !Object.hasOwn(SETTINGS_READ_ACCESS, key));
    expect(undeclared, 'add a row to SETTINGS_READ_ACCESS in server/lib/settings/readAccess.js for each of these keys').toEqual([]);
  });
});
