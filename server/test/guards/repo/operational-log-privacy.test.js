/**
 * Pins the privacy contract from #17561: operational console lines must not
 * interpolate personal identifiers, user-authored titles, upload filenames,
 * host paths, OAuth client IDs or peer addresses.
 * Source-level on purpose: the call sites sit deep inside handlers that need
 * live network/Telegram/OAuth state to execute.
 *
 * Two layers. Every server module is scanned for console calls that print a
 * title or an uploaded or saved filename (#25499), so new code is covered by
 * default. The per-file table below holds the module-specific values (peer
 * addresses, paths, account names) that no general rule can recognize.
 * `.name` stays out of the general rule: it is mostly app, provider and model
 * names.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, parseGuardSource, trackedFiles, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';

// Keyed `<file>::<printed expression>`; the value says why that read is not private.
const ALLOWED = {};

const PRIVATE_NAME = /^(?:title|originalname|originalName|originalFilename|originalFileName)$|Title$/;
const SAVED_FILE_HOLDER = /^(?:saved|upload|uploaded|attachment|file)$/;
// Cheap text filter so only modules that could offend are parsed.
const CANDIDATE = /title|original_?(?:file)?name|(?:saved|upload(?:ed)?|attachment|file)\??\.filename/i;

/** Source text of every private value the expression `node` would print. */
function printedReads(node, source, found = []) {
  if (!node) return found;
  const read = (...nodes) => nodes.forEach((child) => printedReads(child, source, found));
  const text = () => source.slice(node.start, node.end);
  switch (node.type) {
    case 'Identifier':
      if (PRIVATE_NAME.test(node.name)) found.push(text());
      break;
    case 'MemberExpression':
    case 'OptionalMemberExpression': {
      const property = node.computed ? node.property.value : node.property.name;
      const holder = node.object.property?.name ?? node.object.name;
      if (property === 'length') break;
      if (PRIVATE_NAME.test(property) || (property === 'filename' && SAVED_FILE_HOLDER.test(holder))) found.push(text());
      else read(node.object);
      break;
    }
    case 'TemplateLiteral': read(...node.expressions); break;
    // Comparisons yield booleans; only concatenation prints its operands.
    case 'BinaryExpression': if (node.operator === '+') read(node.left, node.right); break;
    case 'LogicalExpression':
      if (node.operator !== '&&') read(node.left);
      read(node.right);
      break;
    case 'ConditionalExpression': read(node.consequent, node.alternate); break;
    case 'CallExpression':
    case 'OptionalCallExpression': read(node.callee.object, ...node.arguments); break;
    case 'ArrayExpression': read(...node.elements); break;
    case 'ObjectExpression': read(...node.properties.map((p) => p.value ?? p.argument)); break;
    case 'SpreadElement':
    case 'AwaitExpression': read(node.argument); break;
    case 'AssignmentExpression': read(node.right); break;
    case 'ArrowFunctionExpression': if (node.body.type !== 'BlockStatement') read(node.body); break;
  }
  return found;
}

/** `{ line, expression }` for each private value a console call in `source` prints. */
function privateLogReads(source) {
  const hits = [];
  walkBabelAst(parseGuardSource(source).program, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
    if (node.callee.object?.name !== 'console') return;
    for (const expression of node.arguments.flatMap((arg) => printedReads(arg, source))) {
      hits.push({ line: source.slice(0, node.start).split('\n').length, expression });
    }
  });
  return hits;
}

const serverModules = trackedFiles(REPO_ROOT).filter(path => path.startsWith('server/')
  && /\.[cm]?js$/.test(path) && !path.startsWith('server/test/') && !/\.test\.[cm]?js$/.test(path));

const FORBIDDEN = {
  'server/services/socialAccounts.js': [/account\.username/],
  'server/services/review.js': [/\$\{title\}/, /\b(?:item|reopened|removed)\.title/],
  'server/routes/brainImport.js': [/originalname/],
  'server/services/telegramBridge.js': [/chatId/, /attachment\.filename/],
  'server/services/telegram.js': [/attachment\.filename/],
  'server/services/telegramCheckins.js': [/CHECKINS_FILE/],
  'server/services/googleOAuthAutoConfig.js': [/credentials\.clientId/],
  'server/services/instances.js': [/\$\{address\}/, /existing\.address/, /peer\.host\}/, /normalizedHost/, /peerBaseUrl/],
  'server/services/obsidian.js': [/vault\.name/, /removed\.name/, /\$\{path\}/, /fullPath/, /notePath/],
  'server/lib/icloudFile.js': [/\$\{path\}/, /\.message\}/],
  'server/services/mortalLoom/importer.js': [/\$\{path\}/, /\.message\}/],
  'server/services/mortalLoom/icloudWatcher.js': [/\$\{path\}/, /\.message\}/],
  'server/services/insightsService.js': [/\$\{path\}/, /\.message\}/],
  'server/services/timeCapsule.js': [/\$\{path\}/, /\.message\}/],
  'server/services/sharing/watcher.js': [/\.name\}/, /manifestsDir/, /err\??\.message/, /\$\{(?:basename\(path\)|file)\}/],
  'server/services/x.js': [/account\.username/],
  'server/services/brain/brainMemoryBridge.js': [/record\.name/, /record\.title/],
  'server/services/notifications.js': [/newNotification\.title/],
  'server/services/humanActionReminders.js': [/reminded\.title/],
  'server/services/humanActions.js': [/plan\.title/],
  'server/services/goalCalendarScheduler.js': [/goal\.title/],
  'server/services/catalog/catalogIngestSources.js': [/\$\{finalUrl\}/, /\$\{filename\}/],
  'server/services/catalog/catalogMedia.js': [/filename \|\|/],
  'server/routes/uploads.js': [/saved\.filename/],
  'server/routes/attachments.js': [/saved\.filename/],
  'server/routes/screenshots.js': [/saved\.filename/],
  'server/services/youtubeIngest.js': [/meta\.title/],
  'server/services/videoDownload.js': [/entry\.(?:title|filename)/, /\$\{url\}/],
  'server/services/feeds.js': [/feed\.url/, /\.title\}/],
  'server/services/xSaved/polling.js': [/account\.username/],
  'server/routes/brainLinks.js': [/bucket\.name/],
  'server/services/character.js': [/event\.description/],
  'server/routes/brainSongbook.js': [/song\.title/, /\.filename/],
  'server/services/sharing/importer.js': [/bucket\.name/],
  'server/services/sharing/importerInbox.js': [/bucket\.name/],
  'server/services/sharing/exporter.js': [/bucket\.name/, /\$\{sourcePath\}/, /err\.message/],
  'server/services/sharing/annotationsSync.js': [/bucket\.name/, /res\.filename/, /manifestsDir\}/, /dirStat\.message/, /export to bucket.*err\.message/],
  'server/services/trackYoutubeImport.js': [/\$\{url\}/, /track\.title/],
  'server/services/trackSunoImport.js': [/\$\{url\}/, /track\.title/],
  'server/lib/telegramDeliverables.js': [/spec\.path/, /\.filename/],
  // Board and song names reach these lines as `.name` or a title-derived slug.
  'server/services/moodBoard/db.js': [/input\.name/],
  'server/services/musicVideo/autonomous/autonomousBoard.js': [/spec\.name/],
  'server/services/chiptune.js': [/\$\{name\}/, /audioFilename/],
  'server/services/rounds.js': [/audioFilename/],
  // Creative-work names, and LoRA filenames that can name a real person.
  'server/services/deckRender.js': [/deck\.name/],
  'server/services/deckPrompts.js': [/deck\.name/],
  'server/services/deckPrint.js': [/deck\.name/],
  'server/services/tabletop/deckImport.js': [/deck\.name/],
  'server/services/universeBuilderRender.js': [/universe\.name/],
  'server/services/codeAnimation/index.js': [/universe\??\.name/],
  'server/services/scheduledHandlers/universeBibleDescribe.js': [/universeName/],
  'server/services/scheduledHandlers/universeBibleImages.js': [/universeName/],
  'server/services/importer/importerAnalyze.js': [/SeriesName|series\??\.name/],
  'server/services/videoTimeline/local.js': [/project\.name/],
  'server/services/pipeline/visualStageHelpers.js': [/character\??\.name/, /\.filename/],
  // Names the user typed: loop names fall back to the prompt, and the rest are creative-work or project names.
  'server/services/loops.js': [/loop\.name/, /prompt/],
  'server/services/projectDbStore.js': [/input\.name/],
  'server/services/projectFileStore.js': [/input\.name/],
  'server/services/universeCanon.js': [/removed\.name/],
  'server/services/pipeline/perspectiveRewrite.js': [/pov\.name/],
  'server/services/tabletop/records.js': [/game\.name/],
  'server/services/tabletop/print.js': [/game\.name/],
  'server/services/tabletop/render.js': [/game\.name/],
  'server/services/musicVideo/coverArtShared.js': [/style\.name/],
  'server/services/requestedCollectionHook.js': [/target\.name/],
  'server/services/featureAgents.js': [/\.name\}/],
  // Screenshot refs and host paths are logged as an index or an error code; the vision answer is logged by length only.
  'server/lib/aiToolkit/internal/apiStreamExecutor.js': [/screenshotPath/, /Failed to load screenshot.*\$\{err\.message\}/],
  'server/services/visionTest.js': [/imagePath/, /responseContent(?!\.length)/],
  'server/lib/ffmpeg/transforms.js': [/\${videoPath}/, /installed\.reason/]
};

const instanceModules = trackedFiles(REPO_ROOT).filter(path => path.startsWith('server/services/instances/')
  && path.endsWith('.js') && !path.endsWith('.test.js'));

const consoleLines = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8')
  .split('\n')
  .filter((l) => /\bconsole\s*\.\s*(log|warn|error)\s*\(/.test(l));

describe('operational logs omit personal and machine-identifying values', () => {
  it('no server module prints a title or an uploaded or saved filename', () => {
    const printed = serverModules.flatMap((file) => {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8');
      if (!source.includes('console') || !CANDIDATE.test(source)) return [];
      return privateLogReads(source).map(({ line, expression }) => ({ key: `${file}::${expression}`, at: `${file}:${line} ${expression}` }));
    });
    expect(printed.filter(({ key }) => !(key in ALLOWED)).map(({ at }) => at), 'log an id or a count instead').toEqual([]);
    const seen = new Set(printed.map(({ key }) => key));
    for (const [key, reason] of Object.entries(ALLOWED)) {
      expect(reason?.trim(), `${key} needs a reason`).toBeTruthy();
      expect(seen.has(key), `${key} no longer matches; remove it`).toBe(true);
    }
  });

  it('recognizes the printed forms and ignores values that are not printed', () => {
    const printed = (args) => privateLogReads(`console.log(${args});`).map((hit) => hit.expression);
    expect(printed('`made ${x.title}`')).toEqual(['x.title']);
    expect(printed('`made "${clean(song?.title) || song.id}"`')).toEqual(['song?.title']);
    expect(printed('\n  "upload " + req.file.originalname,\n  saved.filename,\n  { issueTitle }')).toEqual(['req.file.originalname', 'saved.filename', 'issueTitle']);
    expect(printed('`title ${x.title ? x.id : 0} ${x.title.length} ${x.title === y} ${filename}`')).toEqual([]);
  });

  for (const [file, patterns] of Object.entries(FORBIDDEN)) {
    it(file, () => {
      const files = file === 'server/services/instances.js' ? [file, ...instanceModules] : [file];
      const lines = files.flatMap(consoleLines);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        for (const p of patterns) expect(line, `${p} in: ${line.trim()}`).not.toMatch(p);
      }
    });
  }
});
