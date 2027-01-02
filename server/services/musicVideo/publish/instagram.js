/**
 * Instagram Reels adapter (#9282), driving instagram.com's create flow (a
 * video post is shared as a reel).
 *
 * Hard-won rules: keep the Original crop (the default square crop cuts a 9:16 cut in half), type
 * the caption into the focused box (it ignores synthetic paste) with no "@" (the mention picker
 * swallows the next word — payloads strip it), apply "Add AI label" under Advanced settings only when explicitly requested, and
 * NEVER press Escape: it opens "Discard post?".
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, clickVisibleText, ensureToggleBeside, loginRequired, step, waitForPageReady } from './browser.js';

const HOME_URL = 'https://www.instagram.com/';
const label = 'Instagram';
const FACEBOOK_REEL_GUIDANCE = 'Could not verify the connected Facebook destination or reel switch. Check the Instagram composer before sharing.';

// The caption composer can share one reel to an already connected Facebook
// destination. Never touch Accounts Center, another switch, or the global opt-out.
function facebookReelControl({ action = 'read', expected } = {}) {
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  const normalized = value => String(value || '').replace(/\s+/g, ' ').trim();
  const dialogs = [...document.querySelectorAll('[role=dialog],dialog')].filter(visible);
  const composers = dialogs.filter(dialog => [...dialog.querySelectorAll('[aria-label="Add a caption..."]')].some(visible));
  if (composers.length !== 1) return null;
  const composer = composers[0];
  const otherDialogs = dialogs.filter(dialog => dialog !== composer && !dialog.contains(composer));
  if (action !== 'opt-out' && otherDialogs.length) return null;
  const markers = [...composer.querySelectorAll('img[alt="Share to Facebook"], [role=img][aria-label="Share to Facebook"], svg[aria-label="Share to Facebook"]')].filter(visible);
  if (markers.length === 0 && action === 'expand') {
    const sections = [...composer.querySelectorAll('button,[role=button]')].filter(node => visible(node)
      && normalized(node.innerText) === 'Share to' && node.getAttribute('aria-expanded') === 'false');
    if (sections.length !== 1) return null;
    sections[0].click();
    return true;
  }
  if (markers.length !== 1) return null;
  // Only the nearest bounded row with the named destination AND a unique switch.
  for (let row = markers[0].parentElement; row && row !== composer; row = row.parentElement) {
    const switches = [...row.querySelectorAll('[role=switch],input[type=checkbox]')].filter(visible);
    if (switches.length > 1) return null;
    if (switches.length !== 1) continue;
    const match = normalized(row.innerText).match(/^(.{1,100}?) Facebook\s*[·•]\s*(Public|Friends|Only me)$/);
    if (!match || /\b(?:Share to|Advanced settings|Add AI label)\b/i.test(match[1])) return null;
    const control = switches[0];
    // The observed composer switch can be unnamed, but an explicit name for
    // another control overrides adjacency. Follow accessible-name sources and
    // refuse an unresolved labelled-by reference rather than guessing.
    const labelledBy = normalized(control.getAttribute('aria-labelledby'));
    const labelNodes = labelledBy ? labelledBy.split(' ').map(id => document.getElementById(id)) : [];
    if (labelNodes.some(node => !node)) return null;
    const controlName = normalized(labelNodes.map(node => node.textContent).join(' '))
      || normalized(control.getAttribute('aria-label'))
      || normalized([...control.labels || []].map(node => node.textContent).join(' '))
      || normalized(control.innerText) || normalized(control.getAttribute('title'));
    if (controlName && !/^(?:(?:also )?share(?: (?:this |the )?reel)? (?:to|on) )?Facebook(?: sharing)?$/i.test(controlName)) return null;
    const checked = control.getAttribute('aria-checked');
    const on = checked === 'true' ? true : checked === 'false' ? false : control.matches('input[type=checkbox]') ? control.checked : null;
    if (on === null || control.disabled || control.getAttribute('aria-disabled') === 'true') return null;
    const state = { destination: match[1], visibility: match[2], on };
    if (action === 'opt-out') {
      if (state.destination !== expected.destination || state.visibility !== expected.visibility) return null;
      // Only this explicitly reel-scoped button is allowed, never "Stop sharing all reels".
      const confirmations = otherDialogs.filter(dialog => [...dialog.querySelectorAll('h1,h2,h3,[role=heading],span,div')]
        .some(node => visible(node) && normalized(node.innerText) === 'Stop sharing to Facebook?'));
      if (confirmations.length !== 1 || otherDialogs.length !== 1) return null;
      const buttons = [...confirmations[0].querySelectorAll('button,[role=button]')].filter(node => visible(node)
        && normalized(node.innerText) === "Don't share this reel");
      if (buttons.length !== 1) return null;
      buttons[0].click();
      return true;
    }
    if (action === 'wait-for-state' && (state.destination !== expected.destination || state.visibility !== expected.visibility || state.on !== expected.on)) return null;
    if (action === 'toggle') {
      if (state.destination !== expected.destination || state.visibility !== expected.visibility || state.on !== expected.on) return null;
      control.click();
    }
    return state;
  }
  return null;
}

async function prepareFacebookReelSharing(page, want) {
  const guidance = FACEBOOK_REEL_GUIDANCE;
  let before = await page.evaluate(facebookReelControl);
  if (!before && await page.evaluate(facebookReelControl, { action: 'expand' }) === true) {
    before = await page.waitForFunction(facebookReelControl, { action: 'read' }, { timeout: 3000, polling: 100 })
      .then(() => page.evaluate(facebookReelControl), () => null);
  }
  if (!before) return { 'Facebook reel sharing': guidance };
  const destination = `${before.destination} · ${before.visibility}`;
  const result = text => ({ 'Facebook destination': destination, 'Facebook reel sharing': text });
  if (before.on === want) return result(want ? 'On for this reel (not posted yet)' : 'Off for this reel');
  if (!await page.evaluate(facebookReelControl, { action: 'toggle', expected: before })) return result(guidance);
  if (!want) {
    // A global preference dialog may appear after clicking. Wait for the exact
    // confirmation, then press ONLY the reel-specific choice. Unknown UI is left untouched.
    const confirmed = await page.waitForFunction(() => [...document.querySelectorAll('[role=dialog],dialog')]
      .some(dialog => dialog.getClientRects().length && [...dialog.querySelectorAll('button,[role=button]')]
        .some(node => node.getClientRects().length && node.innerText.trim() === "Don't share this reel")),
    null, { timeout: 3000, polling: 100 }).then(() => true, () => false);
    if (!confirmed || !await page.evaluate(facebookReelControl, { action: 'opt-out', expected: before })) return result(guidance);
  }
  // Check the actual switch and same destination, not merely the return from click.
  const after = await page.waitForFunction(facebookReelControl, { action: 'wait-for-state', expected: { ...before, on: want } },
    { timeout: 3000, polling: 100 }).then(() => page.evaluate(facebookReelControl), () => null);
  if (!after || after.destination !== before.destination || after.visibility !== before.visibility || after.on !== want) return result(guidance);
  return result(want ? 'On for this reel (not posted yet)' : 'Off for this reel');
}

export const instagramAdapter = {
  label,
  async prepare(page, payload) {
    await step(label, 'open Instagram', () => page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for Instagram', () => waitForPageReady(page, {
      signedOutUrl: /accounts\/login/,
      signedOutSelector: 'input[name=password]',
      readySelector: 'svg[aria-label="New post"], svg[aria-label="Post"]',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, HOME_URL);
    await step(label, 'start a new post', async () => {
      await page.evaluate(() => {
        // The nav's create icon was "New post"; it is now "Post" and opens the file picker directly.
        // Feed items carry no "Post" icon, but take the nav's (leftmost) one to be safe.
        const shown = (label) => [...document.querySelectorAll(`svg[aria-label="${label}"]`)].filter((s) => s.getBoundingClientRect().width > 0);
        const icon = shown('New post')[0] || shown('Post').sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0];
        (icon?.closest('a,[role=link],[role=button]') || icon?.parentElement)?.click();
      });
      await page.waitForFunction(() => Boolean(document.querySelector('input[type=file][accept*=video]'))
        || [...document.querySelectorAll('a,[role=link],[role=button]')].some((e) => e.offsetParent && e.innerText.trim() === 'Post'), null, { timeout: 3000, polling: 100 }).catch(() => {});
      await page.evaluate(() => [...document.querySelectorAll('a,[role=link],[role=button]')].find((e) => e.offsetParent && e.innerText.trim() === 'Post')?.click());
    });
    await step(label, 'upload the video', () => page.locator('input[type=file][accept*=video]').first().setInputFiles(payload.video.path, { timeout: T }));
    await page.waitForFunction(() => Boolean(document.querySelector('svg[aria-label="Select crop"]'))
      || [...document.querySelectorAll('button,[role=button]')].some((e) => e.offsetParent && (e.innerText || '').trim() === 'OK'), null, { timeout: T, polling: 250 }).catch(() => {});
    await clickVisibleText(page, 'OK').catch(() => {}); // "Video posts are now shared as reels"
    await step(label, 'keep the original 9:16 crop', async () => {
      await page.locator('svg[aria-label="Select crop"]').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
      await page.evaluate(() => [...document.querySelectorAll('svg[aria-label="Select crop"]')][0]?.closest('button,[role=button],div')?.click());
      await page.waitForFunction(() => [...document.querySelectorAll('span,div')]
        .some((e) => e.offsetParent && e.children.length <= 1 && e.innerText.trim() === 'Original'), null, { timeout: 5000, polling: 100 }).catch(() => {});
      await page.evaluate(() => {
        const opts = [...document.querySelectorAll('span,div')].filter((e) => e.offsetParent && e.children.length <= 1 && e.innerText.trim() === 'Original');
        opts[opts.length - 1]?.click();
      });
    });
    for (const [i, where] of ['go to Edit', 'go to the caption'].entries()) {
      await step(label, where, async () => {
        await clickVisibleText(page, 'Next', { selector: '[role=dialog] [role=button],[role=dialog] button' });
        if (i === 0) {
          await page.locator('svg[aria-label="Select crop"]').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
          await page.waitForFunction(() => [...document.querySelectorAll('[role=dialog] [role=button],[role=dialog] button')]
            .some((e) => e.offsetParent && (e.innerText || '').trim() === 'Next'), null, { timeout: 10_000, polling: 100 }).catch(() => {});
        } else {
          await page.locator('[aria-label="Add a caption..."]').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
        }
      });
    }
    if (payload.caption) {
      await step(label, 'write the caption', async () => {
        await page.evaluate(() => {
          const box = document.querySelector('[aria-label="Add a caption..."]');
          box.focus();
          const sel = window.getSelection();
          sel.selectAllChildren(box);
          sel.collapseToEnd();
        });
        await page.keyboard.type(payload.caption, { delay: 5 });
      });
    }
    const aiLabel = payload.aiLabel !== true ? 'Left unchanged; review disclosure before posting' : await step(label, 'turn on the AI label', async () => {
      await page.evaluate(() => [...document.querySelectorAll('[role=dialog] [role=button],[role=dialog] div')].find((e) => e.offsetParent && e.innerText.trim() === 'Advanced settings')?.click());
      await page.waitForFunction(() => [...document.querySelectorAll('span,div,label')]
        .some((e) => e.children.length === 0 && e.textContent.trim() === 'Add AI label'), null, { timeout: 5000, polling: 100 }).catch(() => {});
      return (await ensureToggleBeside(page, 'Add AI label', { requireKnownState: true })) === true ? 'On' : 'Not confirmed: review Add AI label yourself';
    });
    const facebook = await prepareFacebookReelSharing(page, payload.instagramShareToFacebook !== false)
      .catch(() => ({ 'Facebook reel sharing': FACEBOOK_REEL_GUIDANCE }));
    return { caption: payload.caption, aiLabel, ...facebook };
  },
  async submit(page) {
    await step(label, 'share', () => clickVisibleText(page, 'Share'));
    await step(label, 'wait for the reel to be shared', () => page.waitForFunction(() => /Your reel has been shared|Reel shared/i.test(document.body.innerText), null, { timeout: 180_000 }));
    return { url: null };
  },
};
