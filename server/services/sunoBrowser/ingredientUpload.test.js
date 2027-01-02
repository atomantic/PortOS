import { describe, expect, it } from 'vitest';
import { submitSunoIngredientDraft } from './ingredientUpload.js';

const OLD = '11111111-1111-4111-8111-111111111111';
const NEW_A = '22222222-2222-4222-8222-222222222222';
const NEW_B = '33333333-3333-4333-8333-333333333333';
const AUDIO = '/library/daw-0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f.wav';
const AUDIO_INPUT = 'input[type="file"][accept*="audio"]';
const NO_SIGNALS = { inspected: true, captcha: false, credits: false, signIn: false, contentPolicy: false };
const fields = { audioPath: AUDIO, style: 'dusty boom bap, 96 BPM', lyrics: '[verse]\nhello', title: 'Loop sketch' };

/**
 * A just-enough Playwright page for Suno's Create form. `ui` decides what the
 * page offers; every press is recorded as `role:name` so a test can prove
 * nothing but the upload, the clip confirmation and Create was pressed.
 */
function fakePage(ui = {}) {
  const state = { uploaded: null, created: false, confirmed: false, presses: [], fills: {}, signals: ui.signals ?? NO_SIGNALS };
  const handle = (count, { press, fill, setFiles } = {}) => {
    const item = {
      count: async () => count(),
      waitFor: async () => {},
      click: async () => press?.(),
      fill: async (value) => fill?.(value),
      setInputFiles: async (path) => setFiles?.(path),
    };
    return { ...item, first: () => item, last: () => item };
  };
  const pressed = (role, name) => () => { state.presses.push(`${role}:${name.source}`); };
  const roleHandle = (role, { name } = {}) => {
    const text = name?.source ?? '';
    if (role === 'dialog') {
      return { getByRole: (_role, options) => handle(() => (ui.dialogConfirm && state.uploaded && !state.confirmed ? 1 : 0), {
        press: () => { state.confirmed = true; pressed('dialog-button', options.name)(); },
      }) };
    }
    if (role === 'button' && /create/.test(text)) {
      return handle(() => 1, { press: () => { state.created = true; pressed(role, name)(); state.signals = ui.signalsAfterCreate ?? state.signals; } });
    }
    if (role === 'button' && /audio\$/.test(text)) return handle(() => (ui.opener === false ? 0 : 1), { press: pressed(role, name) });
    if (role === 'menuitem') return handle(() => 1, { press: () => { pressed(role, name)(); if (ui.chooser !== false) state.openChooser?.(); } });
    if (role === 'button' && /remove/.test(text)) return handle(() => (state.uploaded && ui.attached !== false && (!ui.dialogConfirm || state.confirmed) ? 1 : 0));
    if (role === 'tab') return handle(() => 1, { press: pressed(role, name) });
    return handle(() => 0, { press: pressed(role, name) });
  };
  const page = {
    state,
    goto: async () => {},
    url: () => ui.url ?? 'https://suno.com/create',
    on: () => {},
    off: () => {},
    locator: (selector) => {
      if (selector === AUDIO_INPUT) return handle(() => (ui.inputPresent ? 1 : 0), { setFiles: (path) => { state.uploaded = path; } });
      return handle(() => 1, { fill: (value) => { state.fills[selector] = value; } });
    },
    getByRole: roleHandle,
    getByText: () => handle(() => 0),
    // Resolves once the Upload item opens a chooser; otherwise times out like Playwright.
    waitForEvent: () => new Promise((resolve, reject) => {
      state.openChooser = () => resolve({ setFiles: async (path) => { state.uploaded = path; } });
      setTimeout(() => reject(new Error('timeout')), 20);
    }),
    evaluate: async (_fn, arg) => {
      if (arg === undefined) return state.signals;
      return [...(arg === null ? [`/song/${OLD}`] : []), ...(state.created ? (ui.afterCreate ?? [NEW_A, NEW_B]).map((id) => `/song/${id}`) : [])];
    },
    close: async () => {},
  };
  return page;
}

let clock = 0;
const deps = (page) => ({
  connect: async () => ({ browser: { close: async () => {} }, context: { newPage: async () => page } }),
  sleep: async (ms) => { clock += ms; },
  now: () => clock,
});

describe('submitSunoIngredientDraft', () => {
  it('uploads through the intercepted file chooser, fills the form and returns only the new drafts', async () => {
    const page = fakePage({ dialogConfirm: true });
    expect(await submitSunoIngredientDraft(fields, deps(page))).toEqual([NEW_A, NEW_B]);
    expect(page.state.uploaded).toBe(AUDIO);
    expect(page.state.fills['textarea[aria-label="Styles"]:visible']).toBe('dusty boom bap, 96 BPM');
    expect(page.state.fills['input[placeholder*="title" i]:visible']).toBe('Loop sketch');
    expect(page.state.presses.every((press) => !/publish|public|share|visib/i.test(press))).toBe(true);
    expect(page.state.presses.filter((press) => press.startsWith('dialog-button'))).toHaveLength(1);
    expect(page.state.presses.at(-1)).toMatch(/^button:.*create/);
  });

  it('sets an already-present audio input directly and clears lyrics for an instrumental', async () => {
    const page = fakePage({ inputPresent: true });
    await submitSunoIngredientDraft({ ...fields, lyrics: undefined }, deps(page));
    expect(page.state.uploaded).toBe(AUDIO);
    expect(page.state.presses.some((press) => press.startsWith('menuitem'))).toBe(false);
    expect(page.state.fills['[role="textbox"][aria-label="Lyrics editor"],textarea[placeholder*="lyrics" i]']).toBe('');
  });

  it.each([
    ['captcha', 'SUNO_CAPTCHA'], ['signIn', 'SUNO_SIGN_IN_REQUIRED'], ['credits', 'SUNO_CREDITS'], ['contentPolicy', 'SUNO_CONTENT_POLICY'],
  ])('stops with a typed error on a visible %s signal before uploading or creating', async (signal, code) => {
    const page = fakePage({ signals: { ...NO_SIGNALS, [signal]: true } });
    const context = { platform: 'Suno', signal, ...(signal === 'signIn' && { url: 'https://suno.com/create' }) };
    await expect(submitSunoIngredientDraft(fields, deps(page))).rejects.toMatchObject({ code, status: 409, context });
    expect(page.state.uploaded).toBeNull();
    expect(page.state.created).toBe(false);
  });

  it('reports a refusal that appears after Create as its typed error, not a missing song', async () => {
    const page = fakePage({ afterCreate: [], signalsAfterCreate: { ...NO_SIGNALS, credits: true } });
    await expect(submitSunoIngredientDraft(fields, deps(page))).rejects.toMatchObject({ code: 'SUNO_CREDITS' });
  });

  it('reports a human check in a frame no selector reaches as SUNO_CAPTCHA, pressing Create once', async () => {
    const page = fakePage({ afterCreate: [] });
    // The check appears only once Create was pressed, as a frame the DOM query cannot see.
    page.frames = () => (page.state.created ? [{
      url: () => 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile',
      frameElement: async () => ({ isVisible: async () => true }),
    }] : []);
    await expect(submitSunoIngredientDraft(fields, deps(page))).rejects.toMatchObject({
      code: 'SUNO_CAPTCHA',
      message: expect.stringContaining('trying again is safe'),
      context: { submitted: 'no' },
    });
    expect(page.state.presses.filter((press) => /create/.test(press))).toHaveLength(1);
  });

  it('refuses a signed-out browser and a form without an upload control', async () => {
    await expect(submitSunoIngredientDraft(fields, deps(fakePage({ url: 'https://suno.com/sign-in' }))))
      .rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    const page = fakePage({ opener: false });
    await expect(submitSunoIngredientDraft(fields, deps(page))).rejects.toMatchObject({ code: 'PUBLISH_STEP_FAILED' });
    expect(page.state.created).toBe(false);
  });

  it('stops when Suno never shows the audio as attached, without pressing Create', async () => {
    const page = fakePage({ inputPresent: true, attached: false });
    await expect(submitSunoIngredientDraft(fields, deps(page))).rejects.toMatchObject({ code: 'SUNO_UPLOAD_NOT_ATTACHED' });
    expect(page.state.created).toBe(false);
  });
});
