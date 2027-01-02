/**
 * Upload a bounced DAW audio ingredient to Suno's Create form in the signed-in
 * PortOS Browser, fill the style, lyrics and title, and press Create, which
 * makes private drafts in the user's library.
 *
 * Stops with a typed error on a CAPTCHA, sign-in, credits or content-policy
 * signal and never tries to get past one. Never presses Publish, Share or any
 * visibility control: the only buttons pressed are the upload, its clip
 * confirmation, the form's own mode switches and Create.
 */
import { basename, extname } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { sleep as defaultSleep } from '../../lib/fileCore.js';
import { PUBLISH_STEP_TIMEOUT_MS as T, connectPortosBrowser, serializeBrowserOperation as serialize, step } from '../musicVideo/publish/browser.js';
import {
  SUNO_LABEL as LABEL, closeSunoBrowser, fillSunoCustomForm, openSunoCreate, pressSunoCreate, sunoRefusalError, sunoRefusalSignals,
} from './createForm.js';

const AUDIO_INPUT = 'input[type="file"][accept*="audio"]';
const AUDIO_OPENER = /^(\+\s*)?(upload\s+)?audio$/i;
const FILE_CHOOSER_WAIT_MS = 5000;
const UPLOAD_READY_TIMEOUT_MS = 2 * 60 * 1000;
const UPLOAD_POLL_MS = 1000;
// Buttons that only accept the uploaded clip. Nothing about publishing, sharing or visibility matches.
const CONFIRM_CLIP = /^(continue|done|save|confirm|use (this )?audio)$/i;
const ATTACHED_AUDIO = /^(remove|replace|clear) (audio|upload)/i;

async function stopOnRefusal(page) {
  const refusal = sunoRefusalError(await sunoRefusalSignals(page));
  if (refusal) throw refusal;
}

async function attachAudio(page, audioPath) {
  await step(LABEL, 'attach the audio ingredient', async () => {
    const input = page.locator(AUDIO_INPUT);
    if (!await input.count()) {
      const opener = page.getByRole('button', { name: AUDIO_OPENER });
      if (!await opener.count()) throw new Error('the Create form has no Audio upload control');
      // Listening for the chooser makes Playwright intercept it, so no native file dialog opens.
      const chooser = page.waitForEvent('filechooser', { timeout: FILE_CHOOSER_WAIT_MS }).catch(() => null);
      await opener.first().click({ timeout: T });
      const upload = page.getByRole('menuitem', { name: /^upload/i });
      if (await upload.count()) await upload.first().click({ timeout: T });
      const opened = await chooser;
      if (opened) return opened.setFiles(audioPath, { timeout: T });
      if (!await input.count()) throw new Error('the upload control offered no audio file input');
    }
    return input.first().setInputFiles(audioPath, { timeout: T });
  });
}

async function waitForAttachedAudio(page, audioPath, { sleep, now, signal }) {
  const name = basename(audioPath, extname(audioPath));
  const deadline = now() + UPLOAD_READY_TIMEOUT_MS;
  while (now() < deadline) {
    signal?.throwIfAborted();
    await stopOnRefusal(page);
    const confirm = page.getByRole('dialog').getByRole('button', { name: CONFIRM_CLIP });
    if (await confirm.count()) {
      await step(LABEL, 'accept the uploaded clip', () => confirm.last().click({ timeout: T }));
      continue;
    }
    if (await page.getByRole('button', { name: ATTACHED_AUDIO }).count() || await page.getByText(name).count()) return;
    await sleep(UPLOAD_POLL_MS);
  }
  throw new ServerError('Suno: the uploaded audio never showed as attached. Finish it in the PortOS Browser or use the manual steps.', {
    status: 502, code: 'SUNO_UPLOAD_NOT_ATTACHED', context: { platform: LABEL },
  });
}

/** Resolves the ids of the private drafts Create made. */
export async function submitSunoIngredientDraft({ audioPath, style, lyrics, title }, deps = {}) {
  const connect = deps.connect || connectPortosBrowser;
  const timing = { sleep: deps.sleep || defaultSleep, now: deps.now || Date.now, signal: deps.signal };
  return serialize(async () => {
    timing.signal?.throwIfAborted();
    const { browser, context } = await connect();
    let page;
    try {
      page = await context.newPage();
      await openSunoCreate(page);
      await stopOnRefusal(page);
      await attachAudio(page, audioPath);
      await waitForAttachedAudio(page, audioPath, timing);
      await fillSunoCustomForm(page, { style, lyrics, title, instrumental: !lyrics });
      await stopOnRefusal(page);
      return await pressSunoCreate(page, title, timing);
    } finally {
      await closeSunoBrowser(page, browser);
    }
  }, { label: 'Suno audio ingredient' });
}
