/**
 * Shared helpers for JIRA operator CLI scripts under `scripts/ops/`.
 */

import fs from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { safeJSONParse } from '../../server/lib/jsonIo.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, '..', '..');

/**
 * Require the next argv element as the value for a CLI option flag.
 *
 * @param {string[]} args - CLI arguments slice (process.argv.slice(2))
 * @param {number} index - Current flag index in `args`
 * @param {string} flag - Flag name for error reporting
 * @returns {{ value: string, nextIndex: number }}
 */
export function requireFlagValue(args, index, flag) {
  if (index + 1 >= args.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: args[index + 1], nextIndex: index + 1 };
}

/**
 * Parse a non-negative numeric story points argument.
 * Preserves 0 (a valid estimate) and rejects empty or non-numeric input.
 *
 * @param {string} raw
 * @returns {number}
 */
export function parsePoints(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const num = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid --points value "${raw}": expected a non-negative number`);
  }
  return num;
}

/**
 * Load an app entry from `data/apps.json` and verify JIRA integration is enabled.
 *
 * @param {string} appName - Case-insensitive app name to look up
 * @param {{ appsFile?: string, rootDir?: string }} [options]
 * @returns {Promise<object>} Matched app configuration object
 */
export async function loadAppConfig(appName, { appsFile, rootDir = REPO_ROOT } = {}) {
  const targetFile = appsFile ?? join(rootDir, 'data', 'apps.json');
  const content = await fs.readFile(targetFile, 'utf-8');
  const data = safeJSONParse(content, null, { allowArray: false });

  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid JSON in ${targetFile}`);
  }

  const source = data.apps && typeof data.apps === 'object' ? data.apps : data;
  const apps = Object.values(source).filter(entry => entry && typeof entry === 'object');

  const needle = String(appName).toLowerCase();
  const app = apps.find(entry => typeof entry.name === 'string' && entry.name.toLowerCase() === needle);
  if (!app) {
    const names = apps.filter(entry => typeof entry.name === 'string' && entry.name).map(entry => entry.name).join(', ');
    throw new Error(`App "${appName}" not found. Available apps: ${names || '(none)'}`);
  }

  if (!app.jira?.enabled) {
    throw new Error(`JIRA integration not enabled for app "${appName}"`);
  }

  return app;
}
