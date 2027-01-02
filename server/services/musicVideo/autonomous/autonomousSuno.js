/**
 * Generates a Suno song in the signed-in PortOS Browser, exports its WAV and imports it as the project's song.
 *
 * Generate a Suno song in the signed-in PortOS Browser, wait until that render
 * has finished, export only WAV through its Download UI, validate the completed
 * file, check that it is the requested song, and import it directly. Retries
 * reuse submitted song ids so a failed export never repeats Create.
 */
import { copyFile, mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from '../../../lib/childProcess.js';
import { safeChildProcessOptions } from '../../../lib/processEnv.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { sunoSongUrl } from '../../../lib/musicVideo/musicVideoAutonomous.js';
import { openMarkedSunoSongMenu, sunoDownloadDialogSong, waitForSunoSongPage } from '../../../lib/sunoPage.js';
import { escapeRegExp } from '../../../lib/textUtils.js';
import { sleep as defaultSleep } from '../../../lib/fileCore.js';
import { PUBLISH_STEP_TIMEOUT_MS as T, connectPortosBrowser, loginRequired, serializeBrowserOperation as serialize, step } from '../publish/browser.js';
import { readChosenState, readLegacyChosenState, readFormatSelection } from '../sunoControls.js';
import {
  SUNO_CREATE_URL, SUNO_LABEL as LABEL, closeSunoBrowser, fillSunoCustomForm, openSunoCreate, pressSunoCreate,
} from '../../sunoBrowser/createForm.js';

const SUNO_AUDIO_TIMEOUT_MS = 10 * 60 * 1000;
// Separate from the export deadline. Suno lists the new rows as soon as it
// accepts Create; the one Unlock & Download click must not start until the
// chosen render has finished, or the export just waits out its own deadline.
const SUNO_GENERATION_TIMEOUT_MS = 10 * 60 * 1000;
const SUNO_RENDER_POLL_MS = 3000;
// How long an opened version menu may take to list its items.
const SUNO_MENU_WAIT_MS = 5000;
// Second argument to the render-readiness probe. Tests key off it; the page never sees it as DOM.
const SUNO_RENDER_PROBE = 'portos-suno-render';

// An older Suno UI may lack one of the Advanced options: skip it, but say so.
const skipped = (control) => console.log(`⏭️ ${LABEL}: ${control} not found — continuing without it`);

/**
 * The brief's Advanced-form controls (model version, exclude styles, vocal
 * gender, Max Mode). Unset choices are left alone. Best-effort options
 * (exclude styles, vocal gender) skip with a log when absent; explicit model
 * and Max Mode choices must be verified before Create so wrong settings never
 * spend credits.
 */
// Suno's option rows ("Vocal Gender", "Max Mode", "Duration") have a label span
// beside radio inputs or plain buttons. The page also renders a hidden copy of
// each row, so only a visible row counts. Legacy buttons report `data-selected`
// or `aria-pressed` (older builds: the `standard` button variant), and clicking
// a selected button may toggle it off, so leave matching selections alone.
const optionRow = (page, label) => page.locator(`div:has(> div > span:text-is("${label}"))`).filter({ visible: true }).last();
const isSelected = async (button) => (await readChosenState(button)) ?? readLegacyChosenState(button, 'option');
const versionTrigger = (page) => page.locator('button[aria-haspopup="dialog"],button[aria-haspopup="menu"]')
  .filter({ visible: true })
  .filter({ hasText: /^\s*v\d/i });
const parseVersionToken = (text) => /^\s*(v\d[^\s]*)/i.exec(String(text || ''))?.[1] || '';
const normalizeModelChoice = (model) => (typeof model === 'string' ? model.trim() : '');
const normalizeMaxModeChoice = (maxMode) => (maxMode == null ? null : maxMode ? 'on' : 'off');

async function readSunoModel(page) {
  const trigger = versionTrigger(page);
  if (!await trigger.count()) return null;
  return parseVersionToken(await trigger.first().innerText({ timeout: T })) || null;
}

async function chooseInRow(page, label, name) {
  const row = optionRow(page, label);
  if (!await row.count()) return skipped(`the ${label} row`);
  // The buttons' accessible names do not resolve on the current page, so match their text.
  const button = row.locator('button').filter({ hasText: name });
  if (!await button.count()) return skipped(`the ${label} buttons`);
  if (await isSelected(button.first())) return;
  await button.first().click({ timeout: T });
}

async function findRowRadio(row, choice, name) {
  const byValue = row.locator(`input[type="radio"][value="${choice}" i]`);
  if (await byValue.count()) return byValue.first();
  const byLabel = row.locator('label').filter({ hasText: name }).locator('input[type="radio"]');
  if (await byLabel.count()) return byLabel.first();
  return null;
}

async function clickRadioChoice(row, radio, choice, name) {
  const wrappingLabel = row.locator(`label:has(input[type="radio"][value="${choice}" i])`);
  if (await wrappingLabel.count()) {
    await wrappingLabel.first().click({ timeout: T });
    return;
  }
  const id = typeof radio.getAttribute === 'function' ? await radio.getAttribute('id') : null;
  if (id) {
    const forLabel = row.locator(`label[for="${id.replace(/["\\]/g, '\\$&')}"]`);
    if (await forLabel.count()) {
      await forLabel.first().click({ timeout: T });
      return;
    }
  }
  const textLabel = row.locator('label').filter({ hasText: name });
  if (await textLabel.count()) {
    await textLabel.first().click({ timeout: T });
    return;
  }
  await radio.click({ timeout: T });
}

async function readSunoMaxMode(page) {
  const row = optionRow(page, 'Max Mode');
  if (!await row.count()) return null;
  const onRadio = await findRowRadio(row, 'on', /^on$/i);
  const offRadio = await findRowRadio(row, 'off', /^off$/i);
  if (onRadio || offRadio) {
    const onChecked = onRadio ? await onRadio.isChecked() : false;
    const offChecked = offRadio ? await offRadio.isChecked() : false;
    if (onChecked && !offChecked) return 'on';
    if (offChecked && !onChecked) return 'off';
    return null;
  }
  const onButton = row.locator('button').filter({ hasText: /^on$/i });
  const offButton = row.locator('button').filter({ hasText: /^off$/i });
  const hasOn = await onButton.count();
  const hasOff = await offButton.count();
  if (!hasOn && !hasOff) return null;
  const onSelected = hasOn ? await isSelected(onButton.first()) : false;
  const offSelected = hasOff ? await isSelected(offButton.first()) : false;
  if (onSelected && !offSelected) return 'on';
  if (offSelected && !onSelected) return 'off';
  return null;
}

async function chooseMaxMode(page, wanted) {
  const row = optionRow(page, 'Max Mode');
  if (!await row.count()) return;
  const name = wanted === 'on' ? /^on$/i : /^off$/i;
  const radio = await findRowRadio(row, wanted, name);
  if (radio) {
    if (await radio.isChecked()) return;
    await clickRadioChoice(row, radio, wanted, name);
    return;
  }
  const button = row.locator('button').filter({ hasText: name });
  if (!await button.count()) return;
  if (await isSelected(button.first())) return;
  await button.first().click({ timeout: T });
}

async function chooseSunoModel(page, wanted) {
  const trigger = versionTrigger(page);
  if (!await trigger.count()) return;
  const current = parseVersionToken(await trigger.first().innerText({ timeout: T }));
  if (current.toLowerCase() === wanted.toLowerCase()) return;
  const popup = (await trigger.first().getAttribute('aria-haspopup') || '').trim().toLowerCase();
  await trigger.first().click({ timeout: T });
  // Version items start with the exact version token followed by a tier/blurb
  // ("v6 Pro Powerful. Versatile. …", "v6-wild Pro Best for experimental ideas.",
  // "v6.1 Pro …"): match only the leading token so similar versions never collide.
  const name = new RegExp(`^\\s*${escapeRegExp(wanted)}(?:\\s|$)`, 'i');
  let item;
  if (popup === 'dialog') {
    const dialog = page.getByRole('dialog').filter({ visible: true }).last();
    await dialog.waitFor({ state: 'visible', timeout: SUNO_MENU_WAIT_MS }).catch(() => {});
    item = dialog.getByRole('menuitemradio', { name })
      .or(dialog.getByRole('menuitem', { name }))
      .or(dialog.getByRole('option', { name }))
      .or(dialog.getByRole('radio', { name }))
      .or(dialog.getByRole('button', { name }));
  } else {
    item = page.getByRole('menuitemradio', { name }).or(page.getByRole('menuitem', { name }));
  }
  await item.first().waitFor({ state: 'visible', timeout: SUNO_MENU_WAIT_MS }).catch(() => {});
  if (!await item.count()) {
    await page.keyboard.press('Escape');
    return;
  }
  await item.first().click({ timeout: T });
}

// Some builds clip the collapsed panel without shrinking its fields. Playwright
// still sees them as visible while an ancestor marks the panel inactive.
const EXCLUDE_STYLES = 'input[placeholder="Exclude styles"]';
const ACTIVE_EXCLUDE_STYLES = `${EXCLUDE_STYLES}:visible:not([inert] *, [aria-hidden="true"] *)`;

async function setSunoOptions(page, fields) {
  const wantedModel = normalizeModelChoice(fields.model);
  const wantedMaxMode = normalizeMaxModeChoice(fields.maxMode);
  if (wantedModel) {
    await step(LABEL, 'choose the model version', () => chooseSunoModel(page, wantedModel));
  }
  // Exclude styles, vocal gender and Max Mode sit in the collapsible "More Options" section.
  if (fields.excludeStyles != null || fields.vocalGender || wantedMaxMode !== null) {
    await step(LABEL, 'open More Options', async () => {
      const toggle = page.locator('[aria-expanded]').filter({ visible: true, hasText: /^\s*more options\s*$/i });
      if (await toggle.count()) {
        if (await toggle.first().getAttribute('aria-expanded') !== 'true') await toggle.first().click({ timeout: T });
        return;
      }
      if (await page.locator(ACTIVE_EXCLUDE_STYLES).count()) return;
      const more = page.getByText(/^more options$/i).filter({ visible: true });
      if (!await more.count()) {
        if (wantedMaxMode === null) skipped('the More Options section');
        return;
      }
      await more.first().click({ timeout: T });
    });
  }
  // An explicit '' still fills: Suno keeps the previous draft's exclusions.
  if (fields.excludeStyles != null) {
    await step(LABEL, 'fill exclude styles', async () => {
      if (!await page.locator(EXCLUDE_STYLES).count()) return skipped('the Exclude styles field');
      await page.locator(ACTIVE_EXCLUDE_STYLES).first().fill(fields.excludeStyles, { timeout: T });
    });
  }
  if (fields.vocalGender) {
    await step(LABEL, 'choose the vocal gender', () => chooseInRow(page, 'Vocal Gender', fields.vocalGender === 'female' ? /^female$/i : /^male$/i));
  }
  if (wantedMaxMode !== null) {
    await step(LABEL, `turn Max Mode ${wantedMaxMode}`, () => chooseMaxMode(page, wantedMaxMode));
  }
}

async function verifySunoOptions(page, fields) {
  const wantedModel = normalizeModelChoice(fields.model);
  const wantedMaxMode = normalizeMaxModeChoice(fields.maxMode);
  if (!wantedModel && wantedMaxMode === null) return;
  await step(LABEL, 'verify requested Suno options', async () => {
    const mismatches = [];
    if (wantedModel) {
      const observed = await readSunoModel(page);
      if (!observed || observed.toLowerCase() !== wantedModel.toLowerCase()) {
        mismatches.push({ option: 'model', requested: wantedModel, observed });
      }
    }
    if (wantedMaxMode !== null) {
      const observed = await readSunoMaxMode(page);
      if (observed !== wantedMaxMode) {
        mismatches.push({ option: 'maxMode', requested: wantedMaxMode, observed });
      }
    }
    if (!mismatches.length) return;
    const detail = mismatches.map(({ option, requested, observed }) => {
      const label = option === 'model' ? `model "${requested}"` : `Max Mode "${requested}"`;
      return `${label} (${observed ? `form shows "${observed}"` : 'control not found or unreadable'})`;
    }).join('; ');
    throw new ServerError(
      `Suno: could not verify requested ${detail} before Create. Create was not pressed and no credits were spent; check the Suno Create form in the PortOS Browser or leave the option unset.`,
      { status: 502, code: 'SUNO_OPTION_UNVERIFIED', context: { platform: LABEL, stage: 'verify-options', mismatches } },
    );
  });
}

/**
 * Fill Suno's custom-song form and press Create. Returns the ids of the songs
 * that appeared (Suno makes two takes per request) — the links present before
 * the click are excluded, so an older song in the workspace is never mistaken
 * for ours.
 */
async function submitSunoSong(page, fields, deps = {}) {
  deps.signal?.throwIfAborted();
  await openSunoCreate(page);
  await fillSunoCustomForm(page, fields);
  await setSunoOptions(page, fields);
  await verifySunoOptions(page, fields);
  return pressSunoCreate(page, fields.title, { ...deps, onHumanCheck: askForHumanCheck });
}

// A run is unattended, so nobody is watching the tab: ask the user to take it
// over. Resolves the function that closes the request.
async function askForHumanCheck(page) {
  const session = await page.context().newCDPSession(page);
  const { targetInfo: { targetId } } = await session.send('Target.getTargetInfo')
    .finally(() => session.detach().catch(() => {}));
  const { completeTabHelp, requestTabHelp } = await import('../../browser/helpRequests.js');
  await requestTabHelp({
    targetId,
    site: SUNO_CREATE_URL,
    reason: 'Suno asks "verify you are human". Pass the check in this tab within about a minute so PortOS can finish the song. If the tab has closed, check your Suno library before running the song again.',
  });
  return () => completeTabHelp(targetId);
}

// Container metadata cannot prove audio frames are complete and decodable.
// Preserve the strict decoder boundary from the former CDN adapter, now using
// the completed browser download and accepting only Suno's WAV output.
async function validateSunoAudio(path, { signal, timeoutMs }) {
  const file = await open(path, 'r');
  const header = Buffer.alloc(12);
  const { bytesRead } = await file.read(header, 0, header.length, 0).finally(() => file.close());
  if (bytesRead !== 12 || header.toString('latin1', 0, 4) !== 'RIFF' || header.toString('latin1', 8) !== 'WAVE') return false;
  const { findFfmpeg } = await import('../../../lib/ffmpeg.js');
  const bin = await findFfmpeg();
  if (!bin) throw new ServerError('Suno: audio validation requires ffmpeg', {
    status: 503, code: 'SUNO_AUDIO_VALIDATION_UNAVAILABLE', context: { platform: LABEL },
  });
  signal.throwIfAborted();
  try {
    // Decode every frame without transcoding the source. Restrict both the
    // protocol and demuxer: a downloaded playlist cannot initiate network I/O.
    const { stdout } = await promisify(execFile)(bin, [
      '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode',
      '-protocol_whitelist', 'file', '-format_whitelist', 'wav', '-i', path,
      '-map', '0:a:0', '-progress', 'pipe:1', '-stats_period', '600', '-f', 'null', '-',
    ], safeChildProcessOptions({ signal, timeout: Math.min(timeoutMs, 15_000), killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }));
    if (![...stdout.matchAll(/^out_time_us=(\d+)$/gm)].some((match) => Number(match[1]) > 0)) {
      throw new Error('No decoded audio frames');
    }
    return true;
  } catch {
    if (signal.aborted) throw signal.reason;
    // Raw decoder output contains local paths and must not enter diagnostics.
    throw new ServerError('Suno: downloaded content is not decodable audio', {
      status: 502, code: 'SUNO_AUDIO_INVALID', context: { platform: LABEL, reason: 'decode_failed' },
    });
  }
}

// Suno stamps the container comment of every WAV export with the song it holds:
// "made with suno; created=<iso time>; id=<song id>", the id of its /song/<id> page.
const SUNO_COMMENT_SONG_ID = /(?:^|[;\n])\s*id=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*(?:[;\n]|$)/i;

/** The song id an exported WAV names in its container comment (lower-cased), or null when it names none. */
async function readSunoAudioSongId(path, { signal, timeoutMs }) {
  const { findFfprobe } = await import('../../../lib/ffmpeg.js');
  const bin = await findFfprobe();
  if (!bin) throw new ServerError('Suno: audio validation requires ffprobe', {
    status: 503, code: 'SUNO_AUDIO_VALIDATION_UNAVAILABLE', context: { platform: LABEL },
  });
  signal.throwIfAborted();
  // The decoder's limits: file-only access and the WAV demuxer. A file it
  // cannot read names no song; its stderr holds local paths and is dropped.
  const { stdout } = await promisify(execFile)(bin, [
    '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'wav',
    '-show_entries', 'format_tags=comment', '-of', 'default=nokey=1:noprint_wrappers=1', path,
  ], safeChildProcessOptions({ signal, timeout: Math.min(timeoutMs, 15_000), killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }))
    .catch(() => ({ stdout: '' }));
  if (signal.aborted) throw signal.reason;
  return SUNO_COMMENT_SONG_ID.exec(String(stdout || ''))?.[1].toLowerCase() ?? null;
}

const DOWNLOAD_POLL_MS = 1000;
const downloadKey = (file) => `${file.name}\0${file.modified}`;

async function defaultListDownloads() {
  const { getDownloads } = await import('../../browserService.js');
  return getDownloads();
}

// The PortOS Browser keeps Chrome's native download manager (see
// browser/server.js), so a CDP-attached Playwright never sees a `download`
// event: the WAV just lands in the profile's download directory. Detect it
// there instead — a new .wav (Chrome lists a file only after its .crdownload
// rename) whose size held steady across two polls and which `songOf` says is
// the requested song. Any other new .wav (an unrelated download landing
// meanwhile, or another song's export) is left where it is, never returned.
async function watchDownloadsDir({ listDownloads, baseline, signal, pollMs, songOf }) {
  const sizes = new Map();
  const strays = new Set();
  while (!signal.aborted) {
    const { downloadDir, files } = await listDownloads().catch(() => ({ files: [] }));
    for (const file of files) {
      const key = downloadKey(file);
      if (!/\.wav$/i.test(file.name) || baseline.has(key) || strays.has(key)) continue;
      const steady = file.size > 0 && sizes.get(file.name) === file.size;
      sizes.set(file.name, file.size);
      if (!steady) continue;
      const landed = join(downloadDir, file.name);
      const song = await songOf(landed);
      if (song === 'wanted') return landed;
      strays.add(key);
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  return null;
}

/**
 * Mark the requested song's own options menu on its page. The page lists other
 * songs too (More by this creator, Similar, the playbar), each with its own
 * menu, and the first one on the page belongs to another song. Resolves false
 * when no menu could be tied to the song; a sign-in page is its own error.
 */
async function findSunoSongMenu(page, songId, timeoutMs) {
  const state = await waitForSunoSongPage(page, { songId, timeoutMs }).catch((err) => {
    if (err?.name === 'TimeoutError') return 'not-found';
    throw err;
  });
  if (state === 'signed-out') throw loginRequired(LABEL, SUNO_CREATE_URL);
  return state === 'ready';
}

/** One bounded export, including waiting for the browser to finish saving. */
async function downloadSunoAudio(page, songId, path, {
  timeoutMs = SUNO_AUDIO_TIMEOUT_MS, signal, validateAudio = validateSunoAudio, readAudioSongId = readSunoAudioSongId,
  listDownloads = defaultListDownloads, downloadPollMs = DOWNLOAD_POLL_MS, onProgress, onStage, onSongPage, allowUnlock = true,
  linked = false,
} = {}) {
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const wanted = String(songId).toLowerCase();
  let download;
  let stage = 'open-song';
  let stopped;
  const { promise: stopPromise, reject: rejectStop } = Promise.withResolvers();
  // The operation may already be cancelled before its first await.
  stopPromise.catch(() => {});
  const error = (code, reason, status = 502, detail = `WAV export ${reason}`) => new ServerError(`Suno: ${detail}`, {
    status, code, context: { platform: LABEL, stage, reason },
  });
  const wrongSong = () => error('SUNO_AUDIO_WRONG_SONG', 'song-id-mismatch', 502,
    'the export produced a different song than the one requested, so it was not imported');
  // Importing a file that named no song is how another song's audio once reached a Track.
  const unverified = () => error('SUNO_AUDIO_UNVERIFIED', 'song-id-missing', 502,
    'the exported file does not name the song it holds, so it was not imported');
  // Which song a saved file says it is: 'wanted', 'other', or 'unknown' when it names none.
  const songOf = async (file) => {
    const id = await readAudioSongId(file, { signal: controller.signal, timeoutMs: remaining() });
    if (!id) return 'unknown';
    return String(id).toLowerCase() === wanted ? 'wanted' : 'other';
  };
  const stop = (err) => {
    if (stopped) return;
    stopped = err;
    controller.abort();
    rejectStop(err);
    // Don't await an unresponsive browser during cancellation.
    download?.cancel().catch(() => {});
  };
  const abort = () => stop(error('SUNO_AUDIO_CANCELLED', 'cancelled', 499));
  // A stray file cannot establish what this export downloaded. Identity errors
  // below apply only to the file associated with this browser export.
  const timer = setTimeout(() => stop(error('SUNO_AUDIO_TIMEOUT', 'deadline-exceeded', 504)), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const enter = (name) => { stage = name; onStage?.(name); };
  const bounded = async (name, fn) => {
    if (stopped) throw stopped;
    enter(name);
    return Promise.race([Promise.resolve().then(fn), stopPromise]);
  };
  let onDownload;
  const watch = new AbortController();
  try {
    await bounded('open-song', () => page.goto(sunoSongUrl(songId), { waitUntil: 'domcontentloaded', timeout: remaining() }));
    if (/sign-?in|login|accounts\./i.test(page.url())) throw loginRequired(LABEL, SUNO_CREATE_URL);
    // The signed-in page also carries a private song's title and lyrics; a
    // caller that wants them gets the HTML. Advisory: it never fails the export.
    if (onSongPage) {
      const html = await bounded('read-page', () => page.content()).catch(() => null);
      if (html) { try { onSongPage(html); } catch { /* advisory */ } }
    }
    const requireMenu = async () => {
      if (await bounded('find-song-menu', () => findSunoSongMenu(page, songId, Math.min(remaining(), T)))) return;
      throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'song-menu-not-found', 502,
        "this song's own options menu was not found on its page, so nothing was exported");
    };
    await requireMenu();
    if (linked) {
      let waited = false;
      await bounded('check-song', () => waitForSunoRender(page, songId, {
        linked, signal: controller.signal, onPending: () => { waited = true; enter('generating'); },
      }));
      // The page redraws when the song finishes.
      if (waited) await requireMenu();
    }
    // A click waits for its button to settle, which never happens in a tab behind another one.
    await bounded('open-options', () => page.bringToFront());
    if (!await bounded('open-options', () => openMarkedSunoSongMenu(page, { remaining, signal: controller.signal }))) {
      throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'song-menu-did-not-open', 502,
        "this song's options menu did not open, so nothing was exported");
    }
    await bounded('open-download', () => page.getByRole('menuitem', { name: 'Download', exact: true }).click({ timeout: remaining() }));
    const formats = ['WAV', 'M4A', 'MP3', 'MP4 video asset'].map((name) => page.getByRole('button', { name, exact: true }));
    const selected = await bounded('select-wav', () => readFormatSelection(formats));
    if (selected === null) throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'format-selection-unreadable');
    for (let index = 0; index < formats.length; index += 1) {
      if (selected[index] !== (index === 0)) await bounded('select-wav', () => formats[index].click({ timeout: remaining() }));
    }
    // Fail closed if Suno changes selection behavior: never unlock an export
    // while another format remains selected or WAV failed to become selected.
    const verified = await bounded('verify-wav', () => readFormatSelection(formats));
    if (verified === null) throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'format-selection-unreadable');
    if (verified.some((state, index) => state !== (index === 0))) throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'format-selection-failed');
    // The dialog quotes its song's title: never spend a download on another song's.
    if (await bounded('verify-dialog', () => page.evaluate(sunoDownloadDialogSong)) === 'other') {
      throw error('SUNO_AUDIO_WRONG_SONG', 'dialog-names-another-song', 502,
        'the Download dialog opened for a different song, so nothing was exported');
    }
    // Register before clicking; a completed export can emit immediately. Own
    // the listener so timeout/cancellation can remove it without waiting for a
    // second Playwright timeout. Never repeat an Unlock & Download click.
    const started = new Promise((resolve) => {
      onDownload = (value) => { download = value; resolve(value); };
      page.once('download', onDownload);
    });
    const baseline = new Set((await bounded('snapshot-downloads', () => listDownloads().catch(() => ({ files: [] })))).files.map(downloadKey));
    // A public-link import can try WAV before the free CDN without spending an unlock.
    if (!allowUnlock && await bounded('check-unlock', () => page.getByRole('button', { name: 'Unlock & Download', exact: true }).isVisible())) {
      throw error('SUNO_AUDIO_LOCKED', 'unlock-required');
    }
    const name = allowUnlock ? /^(Unlock & Download|Download)$/ : /^Download$/;
    await bounded('start-download', () => page.getByRole('button', { name }).click({ timeout: remaining() }));
    const landed = await bounded('wait-download', () => Promise.race([
      started.then(() => null),
      watchDownloadsDir({
        listDownloads, baseline, signal: watch.signal, pollMs: downloadPollMs, songOf,
      }),
    ]));
    if (landed) {
      await bounded('save-download', () => copyFile(landed, path));
    } else {
      await bounded('save-download', () => download.saveAs(path));
      if (await bounded('check-download', () => download.failure())) throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'browser-download-failed');
    }
    onProgress?.('validating');
    if (!await bounded('validate-audio', () => validateAudio(path, { signal: controller.signal, timeoutMs: remaining() }))) throw error('SUNO_AUDIO_INVALID', 'invalid-audio');
    // The one gate every saved file passes, however it arrived: only this song's id is accepted.
    const exported = await bounded('identify-audio', () => songOf(path));
    if (exported === 'other') throw wrongSong();
    if (exported === 'unknown') throw unverified();
  } catch (err) {
    if (err instanceof ServerError) throw err;
    // Playwright and ffprobe errors may contain user paths, URLs or page text.
    throw error('SUNO_AUDIO_DOWNLOAD_FAILED', 'export-failed');
  } finally {
    clearTimeout(timer);
    watch.abort();
    signal?.removeEventListener('abort', abort);
    if (onDownload) page.off('download', onDownload);
    // The page owner closes it before removing the staging directory. Cancel
    // also stops pending saveAs work; browser artifact deletion is best effort.
    if (download) {
      download.cancel().catch(() => {});
      download.delete().catch(() => {});
    }
  }
}

// A dead CDP connection must not turn an already timed-out export into an
// unbounded cleanup wait. Close the tab before disconnecting. Cancellation of
// an already dispatched browser action is best effort if CDP is unresponsive;
// we never retry that click, and an aborted operation can never import audio.
const BUSY_RENDER_STATUS = new Set(['submitted', 'queued', 'streaming', 'generating', 'running', 'processing']);
const FAILED_RENDER_STATUS = new Set(['error', 'failed']);
// What collectSunoRenderSnapshot, which runs in the page, notes for a progress bar without words.
const UNLABELLED_PROGRESS = 'progress';

/**
 * Whether a workspace row or song page says this render is finished.
 * `complete` is finished. An in-progress status or a generating/progress label
 * is not, even when a partial clock is already visible — Suno can show one
 * before the download dialog will complete, and that click is never repeated.
 * A positive duration with no in-progress marker counts as finished.
 * A `linked` song, one the user gave the link of, is finished unless its page
 * says otherwise: the page may show no length, and an unlabelled progress bar
 * there can be the player's.
 * Returns `ready`, `failed`, or `pending`.
 */
function sunoRenderPhase(snapshot, { linked = false } = {}) {
  const status = String(snapshot?.status || '').toLowerCase();
  if (FAILED_RENDER_STATUS.has(status)) return 'failed';
  if (status === 'complete') return 'ready';
  if (BUSY_RENDER_STATUS.has(status)) return 'pending';
  const busyLabels = (Array.isArray(snapshot?.busyLabels) ? snapshot.busyLabels : []).map((label) => String(label || '').trim());
  if (busyLabels.some((label) => label && !(linked && label === UNLABELLED_PROGRESS))) return 'pending';
  if (linked) return 'ready';
  const clocks = Array.isArray(snapshot?.clocks) ? snapshot.clocks : [];
  const finished = clocks.some((text) => {
    const match = /^(\d+):(\d{2})$/.exec(String(text).trim());
    return Boolean(match) && Number(match[1]) * 60 + Number(match[2]) > 0;
  });
  return finished ? 'ready' : 'pending';
}

// Leaf clocks and short status labels for one song. The workspace scope is the
// largest ancestor that still contains only this song's link, so a neighbour's
// duration cannot satisfy the wait. On the song page, each other song's row (the
// largest ancestor below <body> whose song links all name that song and which
// holds at most one clock) is ignored for the same reason, so a related song's
// duration beside its link does not count. The clock bound stops that row
// before it takes in this song's own player when the page has no link to it. Runs in the page: no closed-over module state.
function collectSunoRenderSnapshot(request) {
  const wanted = String(request.songId || '').toLowerCase();
  const hrefOf = (anchor) => String(anchor.getAttribute('href') || '').toLowerCase();
  const isThisSong = (anchor) => hrefOf(anchor).includes(`/song/${wanted}`);
  const songIdOf = (anchor) => {
    const match = /\/song\/([0-9a-f-]{36})/i.exec(hrefOf(anchor));
    return match ? match[1] : hrefOf(anchor);
  };
  const singleSong = (node) => new Set([...node.querySelectorAll('a[href*="/song/"]')].map(songIdOf)).size <= 1;
  const clockCount = (node) => [...node.querySelectorAll('span,div,time,p')]
    .filter((el) => el.childElementCount === 0 && /^\d+:\d{2}$/.test(el.textContent.trim())).length;
  const songLinks = [...document.querySelectorAll('a[href*="/song/"]')];
  const link = songLinks.find(isThisSong) || null;
  const onSongPage = location.pathname.toLowerCase().includes(`/song/${wanted}`);
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const foreignRows = onSongPage ? songLinks.filter((anchor) => !isThisSong(anchor)).map((anchor) => {
    let row = anchor;
    for (let node = anchor.parentElement, depth = 0; node && node !== document.body && depth < 12 && singleSong(node) && clockCount(node) <= 1; node = node.parentElement, depth += 1) row = node;
    return row;
  }) : [];
  const foreign = (el) => {
    const owner = el.closest('a[href*="/song/"]');
    return Boolean(owner && !isThisSong(owner)) || foreignRows.some((row) => row.contains(el));
  };
  let scope = onSongPage ? document.body : link;
  if (link && !onSongPage) {
    let node = link;
    for (let depth = 0; node && depth < 12; depth += 1) {
      if (!singleSong(node)) break;
      scope = node;
      node = node.parentElement;
    }
  }
  const inScope = (el) => Boolean(scope && scope.contains(el) && !foreign(el) && visible(el));
  const clocks = [];
  const busyLabels = [];
  for (const el of scope ? scope.querySelectorAll('span,div,time,p') : []) {
    if (!inScope(el)) continue;
    const text = el.textContent.replace(/\s+/g, ' ').trim();
    if (el.childElementCount === 0 && /^\d+:\d{2}$/.test(text)) clocks.push(text);
    const pair = /^(\d+:\d{2}) \/ (\d+:\d{2})$/.exec(text);
    if (pair) clocks.push(pair[2]);
    if (el.childElementCount === 0 && text.length <= 24 && /^(generating|creating|streaming|queued|in progress|\d{1,3}%)[.…]*$/i.test(text)) {
      busyLabels.push(text);
    }
  }
  const busyMarked = (el) => el.getAttribute('role') === 'progressbar' || el.getAttribute('aria-busy') === 'true';
  if (scope && [scope, ...scope.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].some((el) => busyMarked(el) && (el === scope || inScope(el)))) {
    busyLabels.push('progress');
  }
  const statusEl = scope ? [scope, ...scope.querySelectorAll('[data-status]')].find((el) => el.getAttribute('data-status') && (el === scope || inScope(el))) : null;
  return {
    onSongPage,
    hasSongLink: Boolean(link),
    clocks,
    busyLabels,
    status: statusEl ? String(statusEl.getAttribute('data-status') || '') : '',
  };
}

async function readSunoRenderSnapshot(page, songId) {
  return page.evaluate(collectSunoRenderSnapshot, { probe: SUNO_RENDER_PROBE, songId });
}

function generationError(reason, code, status) {
  return new ServerError(`Suno: song generation ${reason}`, {
    status, code, context: { platform: LABEL, stage: 'generating', reason },
  });
}

/**
 * Poll until the chosen render is finished. The export deadline starts only
 * after this returns: an unfinished song's Download dialog never completes,
 * and the Unlock & Download click is not repeated.
 */
async function waitForSunoRender(page, songId, {
  sleep = defaultSleep, now = Date.now, signal, onPending, linked = false,
  generationTimeoutMs = SUNO_GENERATION_TIMEOUT_MS, renderPollMs = SUNO_RENDER_POLL_MS,
} = {}) {
  const deadline = now() + generationTimeoutMs;
  let openedSongPage = false;
  let notedPending = false;
  while (now() < deadline) {
    signal?.throwIfAborted();
    const snapshot = await readSunoRenderSnapshot(page, songId).catch(() => null);
    // A resume opens a blank tab. The create workspace already has the row.
    if (!openedSongPage && snapshot && !snapshot.onSongPage && !snapshot.hasSongLink) {
      openedSongPage = true;
      signal?.throwIfAborted();
      await step(LABEL, 'open the song while it generates', () => page.goto(sunoSongUrl(songId), { waitUntil: 'domcontentloaded', timeout: T }));
      const url = typeof page.url === 'function' ? page.url() : '';
      if (/sign-?in|login|accounts\./i.test(url)) throw loginRequired(LABEL, SUNO_CREATE_URL);
      continue;
    }
    const phase = snapshot ? sunoRenderPhase(snapshot, { linked }) : 'pending';
    if (phase === 'ready') return;
    if (phase === 'failed') throw generationError('failed', 'SUNO_GENERATION_FAILED', 502);
    if (snapshot && !notedPending) {
      notedPending = true;
      try { onPending?.(); } catch { /* progress is advisory */ }
    }
    await sleep(renderPollMs);
  }
  throw generationError('deadline-exceeded', 'SUNO_GENERATION_TIMEOUT', 504);
}

// Suno returns two renders per request; the second is usually the better one.
// A single-id resume (or a one-render result) falls back to the only id.
const pickRender = (ids) => ids[1] ?? ids[0];
// The song the director approved at the song checkpoint: one of this request's renders, or a
// version they made or revised in Suno themselves (any song of the signed-in account).
const chosenRender = (ids, picked) => picked || pickRender(ids);

/**
 * Submit a song to Suno and stop: no export, so no download credit is spent.
 * The song checkpoint parks on these ids until the director picks a render
 * (or revises it in Suno), then `generateSunoSong` exports only the approved song
 * (`songIds` + `exportSongId`).
 */
export async function submitSunoSongOnly(fields, deps = {}) {
  const connect = deps.connect || connectPortosBrowser;
  return serialize(async () => {
    deps.signal?.throwIfAborted();
    const { browser, context } = await connect();
    let page;
    try {
      page = await context.newPage();
      const ids = await submitSunoSong(page, fields, deps);
      await deps.onSubmitted?.(ids);
      return ids;
    } finally {
      await closeSunoBrowser(page, browser);
    }
  });
}

/**
 * Generate (or resume) a song and import its completed, validated WAV.
 * `deps.onProgress(step)` reports the long stage's sub-steps — `opening`,
 * `generating`, `exporting`, `validating`, `importing` — so the run can show
 * where a long stage is. `generating` covers the render wait, which has its own
 * deadline; `exporting` starts only after that render is finished. A throwing
 * reporter never fails the song.
 * `deps.exportSongId` exports that song instead of the default render of `deps.songIds`.
 * `deps.linked` marks `deps.songIds` as a song the user gave the link of rather than one this
 * install created: it is taken as finished unless its page says otherwise, and the export's own
 * deadline covers the whole visit.
 * `deps.onStage(name)` names every single browser step as it starts, `connect-browser` first
 * (the browser queue is behind it), for a caller that shows or times them.
 */
export async function generateSunoSong(fields, deps = {}) {
  const report = (name) => { try { deps.onProgress?.(name); } catch { /* progress is advisory */ } };
  const exportDeps = { ...deps, onProgress: report };
  const connect = deps.connect || connectPortosBrowser;
  const importAudio = deps.importAudio || (async (path, name) => {
    const { importUploadedTrack } = await import('../../pipeline/musicLibrary.js');
    return importUploadedTrack(path, name);
  });
  const dir = await mkdtemp(join(tmpdir(), 'portos-suno-'));
  const path = join(dir, 'song.wav');
  try {
    const songIds = await serialize(async () => {
      deps.signal?.throwIfAborted();
      report('opening');
      deps.onStage?.('connect-browser');
      const { browser, context } = await connect();
      let page;
      try {
        page = await context.newPage();
        if (!deps.songIds?.length) report('generating');
        const ids = deps.songIds?.length ? deps.songIds : await submitSunoSong(page, fields, deps);
        if (!deps.songIds?.length) await deps.onSubmitted?.(ids);
        const songId = chosenRender(ids, deps.exportSongId);
        // A fresh submit already reported `generating`. A resume that finds the
        // render still in progress should say so too; an already-finished song
        // goes straight to export.
        if (!deps.linked) {
          await waitForSunoRender(page, songId, {
            ...deps,
            onPending: () => { if (deps.songIds?.length) report('generating'); },
          });
        }
        report('exporting');
        await downloadSunoAudio(page, songId, path, exportDeps);
        return ids;
      } finally {
        await closeSunoBrowser(page, browser); // disconnect; keep the shared browser running
      }
    });
    deps.signal?.throwIfAborted();
    report('importing');
    const { filename, sizeBytes } = await importAudio(path, 'song.wav');
    return { songId: chosenRender(songIds, deps.exportSongId), songIds, filename, sizeBytes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Read a song's page in the signed-in PortOS Browser, where Suno shows the
 * owner everything it records about the song (its excluded styles among them).
 * Resolves the page HTML; rejects when the browser is unavailable or signed out.
 */
export async function readSunoSongPage(songId, deps = {}) {
  const connect = deps.connect || connectPortosBrowser;
  return serialize(async () => {
    deps.signal?.throwIfAborted();
    const { browser, context } = await connect();
    let page;
    try {
      page = await context.newPage();
      await page.goto(sunoSongUrl(songId), { waitUntil: 'domcontentloaded', timeout: T });
      if (/sign-?in|login|accounts\./i.test(page.url())) throw loginRequired(LABEL, SUNO_CREATE_URL);
      return await page.content();
    } finally {
      await closeSunoBrowser(page, browser);
    }
  });
}

export const __testing = { submitSunoSong, downloadSunoAudio, sunoRenderPhase, collectSunoRenderSnapshot, SUNO_RENDER_PROBE };
