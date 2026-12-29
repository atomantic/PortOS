/**
 * The filled-tab lifecycle shared by publish drafts and Making-Of X drafts.
 *
 * Each draft owns a dedicated PortOS Browser tab, which outlives its CDP session: a detached draft
 * finds its tab again by Chromium target id, and a replacement fill or a discard closes it inside
 * the shared browser queue.
 */
import { randomUUID } from 'node:crypto';
import { removeSharedCopyDir } from '../../../lib/sharing/sharedCopies.js';
import { browserOperationInProgress, connectPortosBrowser, pageTargetId, serializeBrowserOperation } from './browser.js';

// The tab stays open past this: the human publishes from it. After the TTL only
// the CDP session is dropped; the tab closes on Discard, Fill again, or by hand.
const DRAFT_DETACH_MS = 30 * 60 * 1000;

// A fill that failed after the platform kept something (an interrupted X edit, a YouTube upload
// saved as a Private draft) leaves its tab open so the director can finish or inspect it there.
const KEEPS_TAB = new Set(['PUBLISH_EDIT_INTERRUPTED', 'PUBLISH_PARTIAL_FILL']);

/**
 * A draft registry. `emit(draft, state?)` tells the UI a draft changed;
 * `present(draft)` is what the routes return for one.
 */
export function createDraftTabs({ idPrefix, emit, present }) {
  const drafts = new Map();

  /** Drop the CDP session only (the PortOS Browser and the tab keep running). */
  async function detach(draft) {
    clearTimeout(draft.timer);
    const { browser } = draft;
    draft.browser = null;
    draft.page = null;
    await browser?.close().catch(() => {});
  }

  /** Find the draft's tab. Only a fresh connection belongs to the lookup caller. */
  async function findPage(draft, deps = {}, replacement = null) {
    if (draft.page) return { page: draft.page.isClosed() ? null : draft.page };
    if (!draft.targetId) return { page: null };
    let reconnect;
    if (!replacement) {
      try { reconnect = await (deps.connect || connectPortosBrowser)({ launch: false }); } catch { return { page: null }; }
    }
    try {
      const { context } = replacement || reconnect;
      for (const page of context.pages()) {
        if (page !== replacement?.page && await pageTargetId(context, page) === draft.targetId) return { page, reconnect };
      }
      return { page: null, reconnect };
    } catch (err) {
      await reconnect?.browser.close().catch(() => {});
      throw err;
    }
  }

  /** Re-check a detached draft's tab; mark it closed (and tell the UI) when it is gone. */
  async function refresh(draft, deps) {
    if (draft.state === 'closed') return;
    const { page, reconnect } = await findPage(draft, deps);
    await reconnect?.browser.close().catch(() => {});
    if (!page) { draft.state = 'closed'; await removeSharedCopyDir(draft.mediaDir); emit(draft); }
  }

  async function close(draft, deps, replacement = null) {
    drafts.delete(draft.id);
    clearTimeout(draft.timer);
    const { page, reconnect } = await findPage(draft, deps, replacement);
    try {
      await page?.close().catch(() => {});
    } finally {
      await (reconnect?.browser || draft.browser)?.close().catch(() => {}); // disconnects; the PortOS Browser keeps running
    }
    await removeSharedCopyDir(draft.mediaDir);
    emit(draft, 'discarded');
  }

  /**
   * Open a dedicated tab, let `fill(page)` type the post and return the draft's
   * own fields, screenshot it for review and register the draft, then resolve
   * `opened(draft)`. `progress(state, message)` reports the queue and each step.
   * A draft `replaces(previous, draft)` stays available until this one is ready.
   * `mediaDir` holds copies made for this upload. The browser reads them until the tab is gone, so they go with
   * the tab; `sharedCopyGc.js` removes those of a tab that stays open after its post.
   */
  function open({ deps = {}, label, stepLabel, opening, progress, mediaDir, replaces, beforeOpen }, fill, opened) {
    // The PortOS Browser fills one post at a time (X can hold it for minutes while its
    // upload finishes): say what this fill waits on, then what it is doing.
    const holder = browserOperationInProgress();
    if (holder) {
      const what = holder.label ? `${holder.label} to finish` : 'another PortOS Browser task to finish';
      progress('queued', `Waiting for ${what}${holder.status ? ` (${holder.status})` : ''}`);
    }
    let tab = null;
    return serializeBrowserOperation(async () => {
      try { await beforeOpen?.(); }
      catch (err) { await removeSharedCopyDir(mediaDir); throw err; }
      progress('filling', opening);
      const { browser, context } = await (deps.connect || connectPortosBrowser)().catch(async (err) => {
        await removeSharedCopyDir(mediaDir);
        throw err;
      });
      try {
        const page = await context.newPage();
        tab = page;
        const targetId = await pageTargetId(context, page);
        await page.bringToFront();
        const fields = await fill(page);
        const shot = await page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null);
        const id = `${idPrefix}-${randomUUID()}`;
        const screenshot = shot ? `data:image/jpeg;base64,${shot.toString('base64')}` : null;
        const draft = { id, ...fields, mediaDir, page, browser, screenshot, targetId, state: 'open', createdAt: Date.now() };
        // The shared browser queue covers both the lookup and the swap.
        for (const previous of [...drafts.values()]) {
          if (replaces(previous, draft)) await close(previous, deps, { context, page });
        }
        draft.timer = setTimeout(() => { detach(draft).catch(() => {}); }, DRAFT_DETACH_MS);
        draft.timer.unref?.();
        page.once?.('close', () => { if (draft.page === page && draft.state === 'open' && drafts.has(id)) { draft.state = 'closed'; void removeSharedCopyDir(mediaDir); emit(draft); } });
        drafts.set(id, draft);
        return opened(draft);
      } catch (err) {
        if (!KEEPS_TAB.has(err?.code)) {
          await tab?.close().catch(() => {});
          await removeSharedCopyDir(mediaDir);
        }
        await browser.close().catch(() => {});
        throw err;
      }
    }, { label, onStep: (status) => progress('filling', `${stepLabel}: ${status}`), focus: () => tab?.bringToFront() });
  }

  /** A project's live drafts, each with whether its tab is still open (so a reloaded card can rehydrate). */
  async function list(projectId, deps = {}) {
    const mine = [...drafts.values()].filter((draft) => draft.projectId === projectId);
    await Promise.all(mine.filter((draft) => !draft.page).map((draft) => refresh(draft, deps)));
    return mine.map(present);
  }

  /** Close a draft without posting it. */
  async function discard(projectId, draftId, deps = {}) {
    const draft = drafts.get(draftId);
    if (!draft || draft.projectId !== projectId) return false;
    await close(draft, deps);
    return true;
  }

  return { drafts, emit, present, detach, open, list, discard };
}
