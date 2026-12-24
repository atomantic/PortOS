import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAppConfig, parsePoints, requireFlagValue } from './jiraOps.js';

describe('jiraOps', () => {
  describe('requireFlagValue', () => {
    it('returns the next argument and advances index', () => {
      expect(requireFlagValue(['--app', 'my-app'], 0, '--app')).toEqual({
        value: 'my-app',
        nextIndex: 1
      });
    });

    it('throws when the flag has no following value', () => {
      expect(() => requireFlagValue(['--app'], 0, '--app')).toThrow('Missing value for --app');
    });
  });

  describe('parsePoints', () => {
    it('parses zero, decimals, and trimmed integers', () => {
      expect(parsePoints('0')).toBe(0);
      expect(parsePoints('0.5')).toBe(0.5);
      expect(parsePoints(' 3 ')).toBe(3);
    });

    it('rejects empty, negative, or non-numeric values', () => {
      expect(() => parsePoints('')).toThrow('Invalid --points value');
      expect(() => parsePoints('   ')).toThrow('Invalid --points value');
      expect(() => parsePoints('-1')).toThrow('Invalid --points value');
      expect(() => parsePoints('abc')).toThrow('Invalid --points value');
      expect(() => parsePoints('Infinity')).toThrow('Invalid --points value');
    });
  });

  describe('loadAppConfig', () => {
    let tempDir;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'portos-jira-ops-'));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('loads a JIRA-enabled app from a wrapped { apps } file case-insensitively', async () => {
      const appsFile = join(tempDir, 'apps.json');
      await writeFile(appsFile, JSON.stringify({
        apps: {
          app1: { name: 'My-App', jira: { enabled: true, instanceId: 'inst-1', projectKey: 'PROJ' } },
          app2: { name: 'Other-App', jira: { enabled: false } }
        }
      }));

      const app = await loadAppConfig('my-app', { appsFile });
      expect(app.name).toBe('My-App');
      expect(app.jira.projectKey).toBe('PROJ');
    });

    it('loads a JIRA-enabled app from a flat map file', async () => {
      const appsFile = join(tempDir, 'apps.json');
      await writeFile(appsFile, JSON.stringify({
        app1: { name: 'sample-app', jira: { enabled: true, instanceId: 'inst-2', projectKey: 'DEMO' } }
      }));

      const app = await loadAppConfig('SAMPLE-APP', { appsFile });
      expect(app.jira.instanceId).toBe('inst-2');
    });

    it('throws with available app names when the app does not exist', async () => {
      const appsFile = join(tempDir, 'apps.json');
      await writeFile(appsFile, JSON.stringify({
        apps: {
          a: { name: 'alpha', jira: { enabled: true } },
          b: { name: 'beta', jira: { enabled: false } }
        }
      }));

      await expect(loadAppConfig('missing', { appsFile })).rejects.toThrow(
        'App "missing" not found. Available apps: alpha, beta'
      );
    });

    it('throws when JIRA integration is not enabled for the app', async () => {
      const appsFile = join(tempDir, 'apps.json');
      await writeFile(appsFile, JSON.stringify({
        apps: { a: { name: 'alpha', jira: { enabled: false } } }
      }));

      await expect(loadAppConfig('alpha', { appsFile })).rejects.toThrow(
        'JIRA integration not enabled for app "alpha"'
      );
    });

    it('throws on corrupt JSON instead of treating it as an empty app list', async () => {
      const appsFile = join(tempDir, 'apps.json');
      await writeFile(appsFile, '{ not valid json');

      await expect(loadAppConfig('alpha', { appsFile })).rejects.toThrow('Invalid JSON');
    });
  });
});
