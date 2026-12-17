import { describe, expect, it } from 'vitest';
import { computeEffectiveExcludes, DEFAULT_EXCLUDES, isRestorePreservedPath, RESTORE_PRESERVED_RSYNC_EXCLUDES, restoreScopeIsPreservedFile } from './excludes.js';

it('anchors every backup and restore exclude to the data root', () => {
  expect(DEFAULT_EXCLUDES.filter(({ path }) => !path.startsWith('/'))).toEqual([]);
  expect(RESTORE_PRESERVED_RSYNC_EXCLUDES.filter(arg => !arg.startsWith('--exclude=/'))).toEqual([]);
});

const machineLocalCredentialPaths = [
  '/calendar/google-auth/',
  '/spotify/credentials.json',
  '/spotify/credentials.json.*.tmp',
  '/spotify/tokens.json',
  '/spotify/tokens.json.*.tmp',
  '/spotify/cache/',
  '/openclaw/',
  '/agents/accounts.json',
  '/agents/accounts.json.*.tmp',
  '/jira.json',
  '/jira.json.*.tmp',
  '/datadog.json',
  '/datadog.json.*.tmp',
  '/auth-sessions.json',
  '/auth-sessions.json.*.tmp',
  '/settings/runway-creative.oauth.enc*',
  '/settings/suno-mcp.oauth.enc*',
];

describe('Machine-local OAuth and OpenClaw backup exclusions (#19173)', () => {
  it.each(machineLocalCredentialPaths)('keeps %s out of backups even if disabled', (path) => {
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });

  it('anchors credential excludes to the data root', () => {
    const excludes = computeEffectiveExcludes();
    for (const path of machineLocalCredentialPaths) expect(excludes).toContain(path);
    expect(excludes).not.toContain('google-auth/');
    expect(excludes).not.toContain('credentials.json');
    expect(excludes).not.toContain('tokens.json');
    expect(excludes).not.toContain('cache/');
    expect(excludes).not.toContain('openclaw/');
  });

  it.each([
    ['calendar/google-auth', 'Calendar/Google-Auth/credentials.json'],
    ['messages/sessions', 'messages/sessions/signal/data'],
    ['messages/sessions', 'Messages/Sessions/account.enc'],
    ['spotify/credentials.json', 'Spotify/Credentials.JSON'],
    ['spotify/credentials.json.1234.tmp', 'Spotify/Credentials.JSON.1234.TMP'],
    ['spotify/tokens.json', 'SPOTIFY/TOKENS.JSON'],
    ['spotify/tokens.json.1234.tmp', 'SPOTIFY/TOKENS.JSON.1234.TMP'],
    ['spotify/cache', 'Spotify/Cache/raw/response.json'],
    ['openclaw', 'OpenClaw/profiles/default/token.json'],
    ['jira.json', 'JIRA.JSON'],
    ['jira.json.1234.tmp', 'JIRA.JSON.1234.TMP'],
    ['datadog.json', 'Datadog.JSON'],
    ['datadog.json.1234.tmp', 'Datadog.JSON.1234.TMP'],
    ['auth-sessions.json', 'AUTH-SESSIONS.JSON'],
    ['auth-sessions.json.1234.tmp', 'AUTH-SESSIONS.JSON.1234.TMP'],
    ['settings/runway-creative.oauth.enc', 'Settings/Runway-Creative.OAuth.Enc'],
    ['settings/suno-mcp.oauth.enc', 'SETTINGS/SUNO-MCP.OAUTH.ENC'],
    ['settings/runway-creative.oauth.enc.1234.tmp', 'Settings/Runway-Creative.OAuth.Enc.1234.TMP'],
    ['settings/suno-mcp.oauth.enc.abcd.tmp', 'SETTINGS/SUNO-MCP.OAUTH.ENC.ABCD.TMP'],
  ])('preserves %s and nested paths case-insensitively', (root, nested) => {
    expect(isRestorePreservedPath(root)).toBe(true);
    expect(isRestorePreservedPath(nested)).toBe(true);
  });

  it('preserves machine-local chat sessions during restore', () => {
    expect(restoreScopeIsPreservedFile('messages/sessions')).toBe(true);
    const joined = RESTORE_PRESERVED_RSYNC_EXCLUDES.join('\n');
    expect(joined).toContain('--exclude=/[mM][eE][sS][sS][aA][gG][eE][sS]/[sS][eE][sS][sS][iI][oO][nN][sS]');
  });

  it('includes case-insensitive rsync excludes for Runway Creative and Suno MCP OAuth credentials and .tmp staging files', () => {
    const joined = RESTORE_PRESERVED_RSYNC_EXCLUDES.join('\n');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[rR][uU][nN][wW][aA][yY]-[cC][rR][eE][aA][tT][iI][vV][eE].[oO][aA][uU][tT][hH].[eE][nN][cC]');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[sS][uU][nN][oO]-[mM][cC][pP].[oO][aA][uU][tT][hH].[eE][nN][cC]');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[rR][uU][nN][wW][aA][yY]-[cC][rR][eE][aA][tT][iI][vV][eE].[oO][aA][uU][tT][hH].[eE][nN][cC]*');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[sS][uU][nN][oO]-[mM][cC][pP].[oO][aA][uU][tT][hH].[eE][nN][cC]*');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[rR][uU][nN][wW][aA][yY]-[cC][rR][eE][aA][tT][iI][vV][eE].[oO][aA][uU][tT][hH].[eE][nN][cC].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[sS][uU][nN][oO]-[mM][cC][pP].[oO][aA][uU][tT][hH].[eE][nN][cC].*.[tT][mM][pP]');
  });

  it('refuses direct scoped restores targeting Runway Creative or Suno MCP OAuth credentials', () => {
    expect(restoreScopeIsPreservedFile('settings/runway-creative.oauth.enc')).toBe(true);
    expect(restoreScopeIsPreservedFile('settings/suno-mcp.oauth.enc')).toBe(true);
    expect(restoreScopeIsPreservedFile('./Settings/Runway-Creative.OAuth.Enc/')).toBe(true);
    expect(restoreScopeIsPreservedFile('./SETTINGS/SUNO-MCP.OAUTH.ENC/')).toBe(true);
  });
});

describe('Machine-local peer authority backup exclusions', () => {
  it.each([
    '/peer-admin-grants.json',
    '/peer-execution-grants.json',
    '/peer-execution-catalog.json',
    '/peer-execution-authority.json',
    '/peer-execution-recovery.jsonl',
    '/peer-execution/',
    '/peer-admin-grants.json.*.tmp',
    '/peer-execution-grants.json.*.tmp',
    '/peer-execution-catalog.json.*.tmp',
  ])('keeps %s local even if the backup exclusion is disabled', path => {
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
    expect(isRestorePreservedPath(path.slice(1).replace(/\/$/, '').replace('*', 'example').toUpperCase())).toBe(true);
  });
});

describe('Persistent mind decision journal backup policy', () => {
  it('backs the journal up and restores it with data/cos', () => {
    const excludes = computeEffectiveExcludes();
    expect(excludes).not.toContain('/cos/persistent-mind-journal.json');
    expect(isRestorePreservedPath('cos/persistent-mind-journal.json')).toBe(false);
    expect(RESTORE_PRESERVED_RSYNC_EXCLUDES.join('\n')).not.toMatch(/[pP][eE][rR][sS][iI][sS][tT][eE][nN][tT]-[mM][iI][nN][dD]-[jJ][oO][uU][rR][nN][aA][lL]\.[jJ][sS][oO][nN]$/m);
  });

  it('keeps unpublished atomic staging files local even if the exclusion is disabled', () => {
    const path = '/cos/persistent-mind-journal.json.*.tmp';
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
    expect(isRestorePreservedPath('COS/PERSISTENT-MIND-JOURNAL.JSON.1234.tmp')).toBe(true);
  });
});

describe('Autofixer session backup exclusions', () => {
  it('keeps repair session artifacts out of backups even if the exclusion is disabled', () => {
    const path = '/autofixer/sessions/';
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });
});

describe('Managed Python environment backup exclusions', () => {
  it.each(['/python/', '/venvs/'])('keeps %s out of backups even if disabled', (path) => {
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });

  it('anchors the excludes so a user music/python/ directory is not matched', () => {
    const excludes = computeEffectiveExcludes();
    expect(excludes).not.toContain('python/');
    expect(excludes).not.toContain('venvs/');
  });
});

describe('HTTPS certificate backup exclusion', () => {
  it('keeps machine-local HTTPS material out of backups even if disabled', () => {
    const path = '/certs/';
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });
});

describe('Machine-local lock and scratch backup exclusions', () => {
  it.each([
    '/database-maintenance/',
    '/workflow-maintenance/',
    '/database-authority-*.pending',
    '/.peer-execution-authority-lock',
    '/.peer-execution-authority-*.pending',
    '/.peer-execution-adoption-*.pending',
    '/migrations.lock/',
    '/migrations.lock.retired-*/',
    '/migrations.applied.json.tmp-*',
  ])('keeps %s out of backups even if disabled', (path) => {
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });

  it('anchors /workflow-maintenance/ and /migrations.lock.retired-*/ to the data root', () => {
    const excludes = computeEffectiveExcludes();
    expect(excludes).toContain('/workflow-maintenance/');
    expect(excludes).toContain('/migrations.lock.retired-*/');
    expect(excludes).not.toContain('workflow-maintenance/');
    expect(excludes).not.toContain('migrations.lock.retired-*/');
  });

  it.each([
    ['workflow-maintenance/state.json', 'WORKFLOW-MAINTENANCE/transaction/lock'],
    ['migrations.lock.retired-abc-123', 'MIGRATIONS.LOCK.RETIRED-ABC-123/owner.json'],
    ['cos/agents/.branch-policy-revision', 'COS/AGENTS/.BRANCH-POLICY-REVISION.1234.tmp'],
  ])('preserves %s and %s case-insensitively on restore', (lower, upperOrTemp) => {
    expect(isRestorePreservedPath(lower)).toBe(true);
    expect(isRestorePreservedPath(upperOrTemp)).toBe(true);
  });

  it('includes case-insensitive rsync excludes for branch-policy revision temps and retired migration locks', () => {
    const joined = RESTORE_PRESERVED_RSYNC_EXCLUDES.join('\n');
    expect(joined).toContain('--exclude=/[cC][oO][sS]/[aA][gG][eE][nN][tT][sS]/.[bB][rR][aA][nN][cC][hH]-[pP][oO][lL][iI][cC][yY]-[rR][eE][vV][iI][sS][iI][oO][nN]*');
    expect(joined).toContain('--exclude=/[mM][iI][gG][rR][aA][tT][iI][oO][nN][sS].[lL][oO][cC][kK].[rR][eE][tT][iI][rR][eE][dD]-*');
  });
});

describe('Machine-local update control backup exclusions (#22043)', () => {
  it.each([
    '/update-detached/',
    '/dependency-reconcile-pending.json',
  ])('keeps %s out of backups even if disabled', (path) => {
    expect(DEFAULT_EXCLUDES).toContainEqual(expect.objectContaining({ path, overridable: false }));
    expect(computeEffectiveExcludes({ disabledDefaultExcludes: [path] })).toContain(path);
  });

  it('anchors update control excludes to the data root', () => {
    const excludes = computeEffectiveExcludes();
    expect(excludes).not.toContain('update-detached/');
    expect(excludes).not.toContain('dependency-reconcile-pending.json');
  });

  it.each([
    ['update-detached', 'Update-Detached/pid'],
    ['dependency-reconcile-pending.json', 'DEPENDENCY-RECONCILE-PENDING.JSON'],
  ])('preserves %s and %s case-insensitively on restore', (lower, upperOrNested) => {
    expect(isRestorePreservedPath(lower)).toBe(true);
    expect(isRestorePreservedPath(upperOrNested)).toBe(true);
    expect(restoreScopeIsPreservedFile(`./${upperOrNested}/`)).toBe(true);
  });

  it('includes case-insensitive rsync excludes for credential atomicWrite temps and update control files', () => {
    const joined = RESTORE_PRESERVED_RSYNC_EXCLUDES.join('\n');
    expect(joined).toContain('--exclude=/[sS][pP][oO][tT][iI][fF][yY]/[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[sS][pP][oO][tT][iI][fF][yY]/[tT][oO][kK][eE][nN][sS].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[jJ][iI][rR][aA].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[dD][aA][tT][aA][dD][oO][gG].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[aA][uU][tT][hH]-[sS][eE][sS][sS][iI][oO][nN][sS].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[pP][eE][eE][rR]-[eE][xX][eE][cC][uU][tT][iI][oO][nN]-[cC][aA][tT][aA][lL][oO][gG].[jJ][sS][oO][nN].*.[tT][mM][pP]');
    expect(joined).toContain('--exclude=/[uU][pP][dD][aA][tT][eE]-[dD][eE][tT][aA][cC][hH][eE][dD]');
    expect(joined).toContain('--exclude=/[dD][eE][pP][eE][nN][dD][eE][nN][cC][yY]-[rR][eE][cC][oO][nN][cC][iI][lL][eE]-[pP][eE][nN][dD][iI][nN][gG].[jJ][sS][oO][nN]');
  });
});
