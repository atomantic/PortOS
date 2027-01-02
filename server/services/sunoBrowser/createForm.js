/**
 * Shared steps of Suno's Create page in the signed-in PortOS Browser: open the
 * form, fill it, press Create and collect only the songs that request made.
 * Music Video's autonomous song and the DAW's audio-ingredient upload both
 * drive the page through these. Nothing here publishes or changes visibility.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { sunoSongIdsFromHrefs } from '../../lib/musicVideo/musicVideoAutonomous.js';
import { sleep as defaultSleep } from '../../lib/fileCore.js';
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, step } from '../musicVideo/publish/browser.js';

export const SUNO_LABEL = 'Suno';
export const SUNO_CREATE_URL = 'https://suno.com/create';
const LABEL = SUNO_LABEL;
export const SUNO_REFUSAL_SIGNALS = ['captcha', 'credits', 'signIn', 'contentPolicy'];

const REFUSALS = {
  captcha: ['SUNO_CAPTCHA', 'Suno is showing a "verify you are human" check or CAPTCHA. Solve it yourself in the PortOS Browser.'],
  signIn: ['SUNO_SIGN_IN_REQUIRED', 'Sign in to Suno in the PortOS Browser.'],
  credits: ['SUNO_CREDITS', 'Suno reports there are not enough credits for this song.'],
  contentPolicy: ['SUNO_CONTENT_POLICY', 'Suno refused this audio or prompt under its content policy.'],
};

// What the user may do next, once Create has been pressed.
const SUBMITTED_ADVICE = {
  no: 'Suno did not receive the request, so trying again is safe.',
  unknown: 'Suno may have received the request. Check your Suno library first.',
};

/**
 * The typed refusal for the first refusal signal, or null when none is set.
 * `submitted` is given only once Create was pressed.
 */
export function sunoRefusalError(signals, { submitted, ...context } = {}) {
  const signal = SUNO_REFUSAL_SIGNALS.find((name) => signals?.[name]);
  if (!signal) return null;
  const [code, message] = REFUSALS[signal];
  return new ServerError(submitted ? `${message} ${SUBMITTED_ADVICE[submitted]}` : message, {
    status: 409,
    code,
    context: { ...context, platform: LABEL, signal, ...(submitted && { submitted }), ...(signal === 'signIn' && { url: SUNO_CREATE_URL }) },
  });
}

export const songLinks = (page, title = null) => page.evaluate((wantedTitle) => [...document.querySelectorAll('a[href*="/song/"]')]
  // Workspace rows may finish loading after Create. A newly seen href alone
  // is not evidence that this request produced the song.
  .filter((a) => wantedTitle === null || a.textContent.trim() === wantedTitle)
  .map((a) => a.getAttribute('href')), title);

// Observe only this click's bounded network metadata. A Suno POST may be
// analytics rather than generation: neither its presence nor a 2xx proves
// acceptance. Never export URLs, headers, bodies, request errors or account data.
export function observeSunoPosts(page) {
  const posts = new Map();
  let truncated = false;
  let sent = false;
  const request = (req) => {
    const method = req.method();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
    const host = new URL(req.url()).hostname;
    if (!['suno.com', 'suno.ai'].some((domain) => host === domain || host.endsWith(`.${domain}`))) return;
    // Anything that can change something at Suno counts, whatever sent it.
    sent = true;
    if (method !== 'POST' || !['xhr', 'fetch'].includes(req.resourceType())) return;
    if (posts.size >= 16) { truncated = true; return; }
    posts.set(req, { status: null, failed: false });
  };
  const response = (res) => {
    const post = posts.get(res.request());
    if (post) post.status = res.status();
  };
  const failed = (req) => {
    const post = posts.get(req);
    if (post) post.failed = true;
  };
  page.on('request', request);
  page.on('response', response);
  page.on('requestfailed', failed);
  return {
    submitted: () => (sent ? 'unknown' : 'no'),
    snapshot: () => ({
      scope: 'suno-fetch-posts',
      observedPosts: posts.size,
      httpStatuses: [...new Set([...posts.values()].map((post) => post.status).filter((status) => status !== null))].sort((a, b) => a - b),
      failedPosts: [...posts.values()].filter((post) => post.failed).length,
      pendingPosts: [...posts.values()].filter((post) => post.status === null && !post.failed).length,
      truncated,
    }),
    stop: () => {
      page.off('request', request);
      page.off('response', response);
      page.off('requestfailed', failed);
      posts.clear();
    },
  };
}

const HUMAN_CHECK_ADDRESS = /captcha|challenge/i;

// A check widget often sits in a closed shadow root, where no selector reaches
// it. The browser still lists its frame, so match that by address (never the
// query, which can carry unrelated words such as an OAuth code_challenge).
async function humanCheckFrameShowing(page) {
  for (const frame of page.frames?.() ?? []) {
    const address = URL.canParse(frame.url()) ? new URL(frame.url()) : null;
    if (!address || !HUMAN_CHECK_ADDRESS.test(`${address.host}${address.pathname}`)) continue;
    const element = await Promise.resolve().then(() => frame.frameElement()).catch(() => null);
    if (element && await element.isVisible().catch(() => false)) return true;
  }
  return false;
}

export async function sunoRefusalSignals(page) {
  const signals = await page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const text = [...document.querySelectorAll('[role="dialog"],[role="alert"]')]
      .filter(visible).map((el) => el.textContent.toLowerCase()).join(' ');
    // Return fixed signal names only, never the page's private text.
    return {
      inspected: true,
      captcha: [...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible),
      credits: /not enough credits|insufficient credits|out of credits/.test(text),
      signIn: /sign in|log in/.test(text),
      contentPolicy: /content policy|moderation|copyright/.test(text),
    };
  }).catch(() => ({ inspected: false }));
  if (!signals.inspected || signals.captcha) return signals;
  return { ...signals, captcha: await humanCheckFrameShowing(page) };
}

/** Open the Create page; a signed-out visitor is bounced to a sign-in page or sees no create form. */
export async function openSunoCreate(page) {
  await step(LABEL, 'open the create page', () => page.goto(SUNO_CREATE_URL, { waitUntil: 'domcontentloaded', timeout: T }));
  await page.locator('textarea').first().waitFor({ state: 'visible', timeout: T }).catch(() => {});
  const url = typeof page.url === 'function' ? page.url() : '';
  const hasForm = await page.locator('textarea').count();
  if (/sign-?in|login|accounts\./i.test(url) || !hasForm) throw loginRequired(LABEL, SUNO_CREATE_URL);
}

/** Fill the custom (Advanced) form: lyrics, style, title and the instrumental switch. */
export async function fillSunoCustomForm(page, fields) {
  await step(LABEL, 'switch to custom mode', async () => {
    // Current Suno calls custom mode Advanced and exposes it as a tab.
    // Keep the former Custom button for installations seeing the older UI.
    const advanced = page.getByRole('tab', { name: /^advanced$/i });
    const custom = page.getByRole('button', { name: /^custom$/i });
    if (await advanced.count()) await advanced.first().click({ timeout: T });
    else if (await custom.count()) await custom.first().click({ timeout: T });
  });
  await step(LABEL, 'fill the lyrics', async () => {
    const box = page.locator('[role="textbox"][aria-label="Lyrics editor"],textarea[placeholder*="lyrics" i]').first();
    // Clear stored lyrics too: a previous form draft must not turn an
    // instrumental request into a vocal song.
    await box.fill(fields.instrumental ? '' : fields.lyrics || '', { timeout: T });
  });
  await step(LABEL, 'fill the style', async () => {
    const labelled = page.locator('textarea[aria-label="Styles"]:visible');
    if (await labelled.count()) {
      await labelled.first().fill(fields.style, { timeout: T });
      return;
    }
    // Older Advanced forms used an unlabelled Styles box with rotating examples.
    const advanced = await page.locator('[role="textbox"][aria-label="Lyrics editor"]').count();
    const legacy = advanced ? page.locator('textarea:not([aria-label]):not([placeholder="Describe the sound you want"])') : page.locator('textarea[placeholder*="style" i]');
    await legacy.first().fill(fields.style, { timeout: T });
  });
  await step(LABEL, 'fill the title', async () => {
    const title = page.locator('input[placeholder*="title" i]:visible').first();
    if (await title.count()) await title.fill(fields.title, { timeout: T });
  });
  if (fields.instrumental) {
    await step(LABEL, 'turn instrumental on', async () => {
      const instrumental = page.getByRole('button', { name: /^instrumental$/i });
      // Advanced uses an empty lyrics editor for instrumental music.
      if (await instrumental.count()) await instrumental.first().click({ timeout: T });
    });
  }
}

/**
 * Press Create and return the ids of the songs that appeared (Suno makes two
 * takes per request). The links present before the click are excluded, so an
 * older song in the workspace is never mistaken for ours.
 *
 * Create is pressed once and never again, and a human check is left to the user:
 * polling goes on while it shows so they can pass it. `onHumanCheck(page)` is
 * called the first time one shows and may resolve a function that withdraws the
 * request for help once the check is gone.
 */
export async function pressSunoCreate(page, title, { sleep = defaultSleep, now = Date.now, signal, onHumanCheck } = {}) {
  const before = new Set(sunoSongIdsFromHrefs(await songLinks(page)));
  const observer = observeSunoPosts(page);
  try {
    await step(LABEL, 'press Create', async () => {
      signal?.throwIfAborted();
      await page.getByRole('button', { name: /^create( song)?$/i }).last().click({ timeout: T });
    });

    // New rows land at the top of the workspace list once Suno accepts the request.
    const deadline = now() + 90_000;
    const seen = {};
    let lastSignals = { inspected: false };
    let askedForHelp = false;
    let withdrawHelp = null;
    const withdraw = () => Promise.resolve().then(() => withdrawHelp?.())
      .catch((error) => console.warn(`⚠️ Suno could not withdraw the help request: ${error.message}`));
    while (now() < deadline) {
      await sleep(3000);
      // The user may be working in this tab, so one unreadable poll is not the end.
      const fresh = sunoSongIdsFromHrefs(await songLinks(page, title).catch(() => [])).filter((id) => !before.has(id));
      if (fresh.length) {
        await withdraw();
        return fresh;
      }
      const signals = await sunoRefusalSignals(page);
      if (!signals.inspected) continue;
      lastSignals = signals;
      // A toast can be gone by the deadline, so remember what showed.
      for (const name of SUNO_REFUSAL_SIGNALS) seen[name] ||= signals[name];
      if (signals.captcha && !askedForHelp) {
        askedForHelp = true;
        console.log(`⏸️ ${LABEL}: a human check is showing; waiting for the user to pass it`);
        withdrawHelp = await Promise.resolve().then(() => onHumanCheck?.(page))
          .catch((error) => console.warn(`⚠️ Suno could not ask for help with the human check: ${error.message}`));
      }
    }
    const finalSignals = await sunoRefusalSignals(page);
    const refusalSignals = finalSignals.inspected ? finalSignals : lastSignals;
    // After the inspection, so a check passed at the last moment still counts.
    const network = observer.snapshot();
    const submitted = observer.submitted();
    if (!refusalSignals.captcha) await withdraw();
    // A human check counts only while it still shows; one the user passed does not.
    const refusal = sunoRefusalError({ ...seen, captcha: refusalSignals.captcha }, { submitted, network, refusalSignals });
    if (refusal) throw refusal;
    const observed = network.observedPosts
      ? `${network.observedPosts} Suno POST request(s) observed; HTTP statuses: ${network.httpStatuses.join(', ') || 'none'}`
      : 'no Suno POST request observed';
    const ui = refusalSignals.inspected ? 'visible refusal signals: none' : 'refusal inspection unavailable';
    throw new ServerError(`Suno: no matching song appeared after pressing Create (${observed}; failed: ${network.failedPosts}; pending: ${network.pendingPosts}${network.truncated ? '; sample capped' : ''}; ${ui}). ${SUBMITTED_ADVICE[submitted]}`, {
      status: 502, code: 'SUNO_NO_SONG', context: { platform: LABEL, network, refusalSignals, submitted },
    });
  } finally {
    observer.stop();
  }
}

/** Close the tab and disconnect, keeping the shared browser running; neither may hang the caller. */
export async function closeSunoBrowser(page, browser) {
  for (const close of [() => page?.close(), () => browser.close()]) {
    let timer;
    await Promise.race([
      Promise.resolve().then(close).catch(() => {}),
      new Promise(resolve => { timer = setTimeout(resolve, 500); }),
    ]).finally(() => clearTimeout(timer));
  }
}
