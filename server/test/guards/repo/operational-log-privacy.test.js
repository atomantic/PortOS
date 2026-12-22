/**
 * Pins the privacy contract from #17561: operational console lines in these
 * modules must not interpolate personal identifiers, user-authored titles,
 * upload filenames, host paths, OAuth client IDs or peer addresses.
 * Source-level on purpose: the call sites sit deep inside handlers that need
 * live network/Telegram/OAuth state to execute.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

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
  'server/lib/telegramDeliverables.js': [/spec\.path/, /\.filename/]
};

const instanceModules = trackedFiles(REPO_ROOT).filter(path => path.startsWith('server/services/instances/')
  && path.endsWith('.js') && !path.endsWith('.test.js'));

const consoleLines = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8')
  .split('\n')
  .filter((l) => /\bconsole\s*\.\s*(log|warn|error)\s*\(/.test(l));

describe('operational logs omit personal and machine-identifying values', () => {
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
