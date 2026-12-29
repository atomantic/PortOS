/**
 * Notes are social posts, not newsletter drafts. Open the documented
 * Create → Note composer; never click Post.
 *
 * A verified expected account is
 * not exposed by the documented composer, so hand the operator the prepared
 * text and local media instead of attaching to an unverified profile.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, step, waitForPageReady } from './browser.js';
import { ServerError } from '../../../lib/errorHandler.js';

const label = 'Substack Notes';
const HOME = 'https://substack.com/home';
const assertNotesOrigin = (page) => {
  const url = new URL(page.url());
  if (url.origin !== 'https://substack.com') {
    throw new ServerError('Substack Notes left the expected site. Open Notes manually.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
  }
};

export const substackNotesAdapter = {
  label,
  async prepare(page, payload) {
    await step(label, 'open Substack Home', () => page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: T }));
    const create = () => page.getByRole('button', { name: 'Create', exact: true }).first();
    const ready = await step(label, 'wait for Notes controls', () => waitForPageReady(page, {
      signedOutUrl: /\/sign-?in|\/account\/login/,
      ready: async () => { assertNotesOrigin(page); return (await create().count()) > 0; },
      timeoutMs: T,
    }));
    if (ready === 'signed-out') throw loginRequired(label, HOME);
    await step(label, 'open a new Note', async () => {
      assertNotesOrigin(page);
      await create().click({ timeout: T });
      const note = page.getByRole('menuitem', { name: 'Note', exact: true })
        .or(page.getByRole('button', { name: 'Note', exact: true }))
        .or(page.getByRole('link', { name: 'Note', exact: true })).first();
      await note.waitFor({ timeout: T });
      assertNotesOrigin(page);
      await note.click({ timeout: T });
      assertNotesOrigin(page);
    });
    // The composer has no documented, verified account identifier. Do not
    // silently fill text or start uploading under a different signed-in user.
    // The sanitized copy remains available until this handoff tab is discarded.
    return {
      profile: payload.expectedAccount ? `Verify @${payload.expectedAccount}` : 'Verify your active Substack profile',
      note: payload.caption,
      video: payload.video?.name || 'No video (link-only Note)',
      ...(payload.video ? { 'File to attach': payload.video.path } : {}),
      next: 'Check the active profile, paste the Note text, attach the selected video if any, and press Post in Substack. Then record the Note link here. Nothing has been uploaded or posted.',
    };
  },
};
