import { posix, relative } from 'node:path';
import { expect, it } from 'vitest';
import { parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { PATHS } from '../../../lib/paths.js';
import { isRestorePreservedPath, RESTORE_CREDENTIAL_FILES } from '../../../services/backup/excludes.js';
import { collectServerSources, readServerSource } from '../../guardSources.js';

// Owner-only writers also protect portable user data. These established files
// keep their current export and recovery contracts.
const portablePrivateWrites = new Set([
  'services/imessagePrivacy.js:imessage-blocklist.json',
  'services/signalPrivacy.js:signal-blocklist.json',
  'services/calendarAccounts.js:calendar/accounts.json',
  'services/meatspace/meatspaceDailyLog.js:meatspace/daily-log.json',
  'services/meatspace/meatspacePostLearn.js:meatspace/post-learn-decks.json',
  'services/messageAccounts.js:messages/accounts.json',
  'services/messageDrafts.js:messages/drafts.json',
  'services/messageTriageRules.js:messages/triage-rules.json',
  'services/messageUnsubscribeRecords.js:messages/unsubscribes.json',
  'services/persistent/persistentMindJournal.js:cos/persistent-mind-journal.json',
  'services/spotifyPlaylists.js:spotify/playlists.json',
  'services/youtubePlaylists.js:youtube/playlists.json',
]);

function privateWritePaths(source) {
  const { program } = parseGuardSource(source);
  const writers = new Map();
  const locals = new Map();
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      const module = statement.source.value;
      for (const specifier of statement.specifiers) {
        const imported = specifier.imported?.name;
        if ((imported === 'writeSecureJson' && module.endsWith('/secureAuthStore.js'))
          || (imported === 'atomicWrite' && /\/(?:fileCore|fileUtils)\.js$/.test(module))) {
          writers.set(specifier.local.name, imported);
        }
      }
    }
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.kind === 'const') {
      for (const { id, init } of declaration.declarations) {
        if (id.type === 'Identifier') locals.set(id.name, init);
      }
    }
  }
  const initializer = node => node?.type === 'Identifier' ? locals.get(node.name) : node;
  const literal = node => {
    const value = initializer(node);
    return value?.type === 'StringLiteral' ? value.value : undefined;
  };

  // Resolve literal data paths and the standard dataPath/join constructors.
  // Dynamic paths, including the coordinator’s staged copies, are tested at
  // their own public boundaries.
  function dataFile(node) {
    const path = initializer(node);
    if (path?.type === 'StringLiteral') return /^(?:\.\/)?data\/(.+)$/.exec(path.value)?.[1];
    if (path?.type !== 'CallExpression') return undefined;
    const args = path.arguments;
    let segments;
    if (path.callee.name === 'dataPath') {
      segments = args.map(literal);
    } else if ((path.callee.name === 'join' || path.callee.property?.name === 'join')
      && args[0]?.object?.name === 'PATHS') {
      const root = PATHS[args[0].property?.name];
      if (typeof root !== 'string') return undefined;
      const base = relative(PATHS.data, root).replaceAll('\\', '/');
      if (base.startsWith('..')) return undefined;
      segments = [base, ...args.slice(1).map(literal)];
    }
    if (!segments?.every(segment => typeof segment === 'string')) return undefined;
    const name = posix.join(...segments);
    return name !== '.' && !name.startsWith('../') ? name : undefined;
  }

  const paths = new Set();
  walkBabelAst(program, node => {
    if (node.type !== 'CallExpression') return;
    const writer = writers.get(node.callee.name);
    if (!writer) return;
    const [file, , options] = node.arguments;
    if (writer === 'atomicWrite' && !options?.properties?.some(prop =>
      prop.key?.name === 'mode' && initializer(prop.value)?.value === 0o600)) return;
    const name = dataFile(file);
    if (name) paths.add(name);
  });
  return [...paths];
}

it('requires literal private-writer destinations to be declared in MACHINE_LOCAL_PATHS', () => {
  const missing = [];
  const staleExceptions = new Set(portablePrivateWrites);
  for (const file of collectServerSources()) {
    if (file.startsWith('test/')) continue;
    const source = readServerSource(file);
    if (!source.includes('secureAuthStore') && !(source.includes('atomicWrite') && /mode\s*:/.test(source))) continue;
    for (const path of privateWritePaths(source)) {
      const key = `${file}:${path}`;
      if (!isRestorePreservedPath(path) && !RESTORE_CREDENTIAL_FILES.includes(path) && !staleExceptions.delete(key)) {
        missing.push(key);
      }
    }
  }
  expect([...staleExceptions], 'Remove obsolete portable private-writer exceptions').toEqual([]);
  expect(missing, 'Declare each missing data path in MACHINE_LOCAL_PATHS in server/services/backup/excludes.js').toEqual([]);
});

it('recognizes literal destinations of the private writers without treating normal writes as credentials', () => {
  expect(privateWritePaths(`
    import { writeSecureJson as writeSecret } from './secureAuthStore.js';
    import { atomicWrite } from './fileCore.js';
    const SECRET = dataPath('settings', 'new-secret.json');
    writeSecret(SECRET, {});
    writeSecret(path.join(PATHS.data, 'local-key.json'), {});
    writeSecret('data/other-secret.json', {});
    atomicWrite(join(PATHS.settings, 'encrypted-secret.enc'), bytes, { mode: 0o600 });
    atomicWrite(dataPath('normal.json'), bytes);
    atomicWrite(dataPath('public.json'), bytes, { mode: 0o644 });
  `)).toEqual(['settings/new-secret.json', 'local-key.json', 'other-secret.json', 'settings/encrypted-secret.enc']);
});
