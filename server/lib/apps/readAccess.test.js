import { describe, expect, it } from 'vitest';
import { appSchema, processSchema } from '../appValidation.js';
import { APP_READ_ACCESS, openApp } from './readAccess.js';

describe('APP_READ_ACCESS', () => {
  it('says who may read each field of an app', () => {
    // The list leaves out a field with no row, so without this a new field is only missing on another device.
    const undeclared = Object.keys(appSchema.shape).filter((field) => !Object.hasOwn(APP_READ_ACCESS, field));
    expect(undeclared, 'add a row to APP_READ_ACCESS in server/lib/apps/readAccess.js for each of these fields').toEqual([]);
  });

  it('strips operator-only launch fields from processes on open reads while keeping status metadata', () => {
    const projected = openApp({
      id: 'app-1',
      name: 'Example',
      processes: [{
        name: 'example-api',
        port: 8787,
        ports: { api: 8787 },
        description: 'API server',
        cwd: 'apps/api',
        command: 'npm start',
        env: { APP_ROOT: '/example/repo' },
      }],
    });
    expect(projected.processes).toEqual([{
      name: 'example-api',
      port: 8787,
      ports: { api: 8787 },
      description: 'API server',
    }]);
  });
});

describe('processSchema local launch overrides', () => {
  it('accepts safe relative cwd, command, and env overrides', () => {
    const parsed = processSchema.parse({
      name: 'example-api',
      port: 8787,
      cwd: 'apps/api',
      command: 'npm start',
      env: { APP_ROOT: '/example/repo', PORT: 8787 },
    });
    expect(parsed).toMatchObject({ cwd: 'apps/api', command: 'npm start', env: { APP_ROOT: '/example/repo', PORT: 8787 } });
  });

  it.each(['/abs/path', '../escape', 'apps/../../escape', 'C:\\repo'])('rejects unsafe cwd %s', (cwd) => {
    expect(() => processSchema.parse({ name: 'example-api', cwd })).toThrow();
  });

  it('rejects invalid env keys and control characters in commands', () => {
    expect(() => processSchema.parse({ name: 'example-api', env: { 'BAD-KEY': '1' } })).toThrow();
    expect(() => processSchema.parse({ name: 'example-api', command: 'npm start\nrm -rf /' })).toThrow();
  });
});
