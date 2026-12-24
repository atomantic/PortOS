/**
 * Biome lint-coverage guard: every tracked JavaScript file in the repository
 * (outside the lib/slashdo submodule and vendored client/vite.reactRefreshRuntime.js)
 * must be matched by CLIENT_LINT_RE, SERVER_LINT_FILE_RE, or SHARED_LINT_FILE_RE
 * AND included by the corresponding biome.jsonc `files.includes` config so neither
 * new JS files nor Biome config edits can silently bypass Biome in CI, pregate,
 * or `npm run lint`.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readText, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import {
  CLIENT_LINT_RE,
  SERVER_LINT_FILE_RE,
  SHARED_LINT_FILE_RE,
} from '../../../../scripts/lib/serverLintSurface.js';

const EXCLUDED_FILES = new Set([
  // Vendored unchanged from @vitejs/plugin-react; verified for exact parity by
  // client/src/test/viteReactPlugin.test.js.
  'client/vite.reactRefreshRuntime.js',
]);

/** Strip JSONC comments and trailing commas while preserving string literals. */
function parseJsonc(source) {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
}

/** Compile a Biome `files.includes` glob entry into a RegExp. */
function compileBiomeGlob(pattern, { isNegated }) {
  const normalized = pattern.replace(/^\.\//, '');
  let body = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        body += '(?:.+/)?';
        i += 2;
      } else {
        body += '.*';
        i++;
      }
    } else if (ch === '*') {
      body += '[^/]*';
    } else if (ch === '?') {
      body += '[^/]';
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1);
      if (close !== -1) {
        const alts = normalized.slice(i + 1, close).split(',').map(
          (alt) => alt.replace(/[.+^$()[\]\\|]/g, '\\$&'),
        );
        body += `(?:${alts.join('|')})`;
        i = close;
      } else {
        body += '\\{';
      }
    } else if (/[.+^$()[\]\\|]/.test(ch)) {
      body += `\\${ch}`;
    } else {
      body += ch;
    }
  }
  // In Biome `files.includes`, a negated directory path like `!node_modules` or
  // `!lib/slashdo` excludes both the directory itself and all files beneath it.
  const suffix = isNegated ? '(?:/.*)?' : '';
  return new RegExp(`^${body}${suffix}$`);
}

function loadBiomeIncludes(configRelPath) {
  const parsed = parseJsonc(readText(join(REPO_ROOT, configRelPath)));
  return parsed?.files?.includes;
}

function buildBiomeMatcher(includes) {
  const rules = (includes ?? []).map((entry) => {
    const isNegated = entry.startsWith('!');
    const raw = entry.replace(/^!+/, '');
    return { isNegated, re: compileBiomeGlob(raw, { isNegated }) };
  });

  return (relPath) => {
    let included = false;
    for (const rule of rules) {
      if (rule.re.test(relPath)) included = !rule.isNegated;
    }
    return included;
  };
}

const WORKSPACES = [
  {
    name: 'client',
    prefix: 'client/',
    configPath: 'client/biome.jsonc',
    selector: CLIENT_LINT_RE,
  },
  {
    name: 'server',
    prefix: 'server/',
    configPath: 'server/biome.jsonc',
    selector: SERVER_LINT_FILE_RE,
  },
  {
    name: 'root',
    prefix: '',
    configPath: 'biome.jsonc',
    selector: SHARED_LINT_FILE_RE,
  },
];

const isExcluded = (path) => path.startsWith('lib/slashdo/') || EXCLUDED_FILES.has(path);
const matchingWorkspace = (path) => WORKSPACES.find((ws) => ws.selector.test(path));
const ownerWorkspace = (path) => WORKSPACES.find((ws) => ws.prefix && path.startsWith(ws.prefix))
  ?? WORKSPACES[WORKSPACES.length - 1];

describe('Biome lint coverage over tracked JavaScript files', () => {
  const jsFiles = trackedFiles(REPO_ROOT, ['*.js', '*.jsx', '*.mjs', '*.cjs']);
  const workspaceConfigs = new Map(
    WORKSPACES.map((ws) => {
      const includes = loadBiomeIncludes(ws.configPath);
      return [ws.configPath, { includes, matches: buildBiomeMatcher(includes) }];
    }),
  );

  const isBiomeIncluded = (path, ws = ownerWorkspace(path)) => {
    const relPath = ws.prefix ? path.slice(ws.prefix.length) : path;
    return workspaceConfigs.get(ws.configPath).matches(relPath);
  };

  it('finds tracked JavaScript files to verify', () => {
    expect(jsFiles.length).toBeGreaterThan(0);
  });

  it('covers every tracked JavaScript file outside lib/slashdo/ and vendored client/vite.reactRefreshRuntime.js', () => {
    const uncovered = jsFiles.filter((path) => !isExcluded(path) && !matchingWorkspace(path));
    expect(
      uncovered,
      'tracked JavaScript files outside Biome lint selectors; add them to the matching biome.jsonc and scripts/lib/serverLintSurface.js',
    ).toEqual([]);
  });

  it('matches every covered tracked JavaScript file against its actual biome.jsonc files.includes', () => {
    for (const ws of WORKSPACES) {
      const { includes } = workspaceConfigs.get(ws.configPath);
      expect(
        Array.isArray(includes) && includes.length > 0,
        `${ws.configPath} must define a non-empty files.includes array`,
      ).toBe(true);
    }

    const configMismatches = [];
    for (const path of jsFiles) {
      if (isExcluded(path)) continue;
      const ws = matchingWorkspace(path);
      if (!ws) continue;
      if (!isBiomeIncluded(path, ws)) {
        configMismatches.push(`${path} (not matched by ${ws.configPath} files.includes)`);
      }
    }
    expect(
      configMismatches,
      'tracked JavaScript files matched by serverLintSurface.js but excluded by their biome.jsonc files.includes',
    ).toEqual([]);
  });

  it('keeps the explicit exclusion list minimal and accurate', () => {
    const tracked = new Set(jsFiles);
    for (const path of EXCLUDED_FILES) {
      expect(tracked.has(path), `${path} should be tracked`).toBe(true);
      expect(Boolean(matchingWorkspace(path)), `${path} should remain excluded from lint selectors`).toBe(false);
      expect(isBiomeIncluded(path), `${path} should remain excluded by biome.jsonc files.includes`).toBe(false);
    }
  });
});
