import { describe, expect, it } from 'vitest';
import { appSchema } from '../appValidation.js';
import { APP_READ_ACCESS } from './readAccess.js';

describe('APP_READ_ACCESS', () => {
  it('says who may read each field of an app', () => {
    // The list leaves out a field with no row, so without this a new field is only missing on another device.
    const undeclared = Object.keys(appSchema.shape).filter((field) => !Object.hasOwn(APP_READ_ACCESS, field));
    expect(undeclared, 'add a row to APP_READ_ACCESS in server/lib/apps/readAccess.js for each of these fields').toEqual([]);
  });
});
