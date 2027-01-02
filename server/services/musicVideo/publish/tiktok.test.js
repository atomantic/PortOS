import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const timerState = vi.hoisted(() => ({ now: 1_000_000 }));
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn(async (ms = 0) => {
    timerState.now += ms;
  }),
}));

import { tiktokAdapter } from './tiktok.js';

const OVERLAY = '.react-joyride__overlay';

// TikTok Studio's upload page with `tourSteps` onboarding tooltips over the
// form. `buttons` are the tooltip's own buttons (each press closes one step),
// `escape` says whether Escape closes a step, and `late` mounts the tour only
// once the adapter waits for it. The overlay swallows clicks while it is up.
const fakePage = ({ aiState = 'true', stopAtSettings = true, tourSteps = 0, buttons = ['Got it'], escape: pressEscape = false, late = false } = {}) => {
  let tour = late ? 0 : tourSteps;
  let pending = late ? tourSteps : 0;
  const calls = { showMore: 0, aiEvaluations: 0, editorClicked: false, editorClickedUnderTour: false, pressed: [], escapes: 0, buttonSelectors: new Set() };
  const page = {
    calls,
    goto: async () => {},
    url: () => 'https://www.tiktok.com/tiktokstudio/upload',
    waitForFunction: async () => {},
    keyboard: {
      press: async (k) => {
        if (k !== 'Escape') return;
        calls.escapes += 1;
        if (tour && pressEscape) tour -= 1;
      },
    },
    evaluate: async (_fn, arg) => {
      if (_fn.toString().includes('AI-generated content')) { calls.aiEvaluations++; return aiState; }
      if (_fn.toString().includes('Content check lite')) return null;
      if (Array.isArray(arg) && (arg[1] === 'Got it' || arg[1] === 'Skip')) {
        calls.buttonSelectors.add(arg[0]);
        if (!tour || !buttons.includes(arg[1])) return false;
        calls.pressed.push(arg[1]);
        tour -= 1;
        return true;
      }
      return true;
    },
    locator: (sel) => {
      const node = {
        count: async () => (sel === OVERLAY ? (tour ? 1 : 0) : 1),
        waitFor: async (opts) => {
          if (sel !== OVERLAY) return;
          if (opts?.state === 'detached') {
            if (tour) throw new Error('timeout');
            return;
          }
          if (pending) { tour = pending; pending = 0; }
          if (!tour) throw new Error('timeout');
        },
        setInputFiles: async () => {},
        click: async () => {
          if (sel === '[contenteditable=true]') { calls.editorClicked = true; if (tour) calls.editorClickedUnderTour = true; }
          if (sel === 'text=Show more') { calls.showMore++; if (stopAtSettings) throw new Error('stop here'); }
        },
        first: () => node,
      };
      return node;
    },
  };
  return page;
};

const payload = { video: { path: '/tmp/v.mp4' }, caption: 'hello' };
const run = (page) => expect(tiktokAdapter.prepare(page, { ...payload, aiLabel: true })).rejects.toThrow(/stop here/);

describe('TikTok creator label', () => {
  it.each([{}, { aiLabel: false }])('does not open creator label controls by default (%j)', async options => {
    const page = fakePage();
    const summary = await tiktokAdapter.prepare(page, { ...payload, ...options });
    expect(summary.aiLabel).toMatch(/Left unchanged/);
    expect(page.calls.showMore).toBe(0);
    expect(page.calls.aiEvaluations).toBe(0);
  });
  it('only checks the label control for explicit opt-in', async () => {
    const page = fakePage({ stopAtSettings: false, aiState: null });
    const summary = await tiktokAdapter.prepare(page, { ...payload, aiLabel: true });
    expect(summary.aiLabel).toMatch(/Not confirmed/);
    expect(page.calls.showMore).toBe(1);
    expect(page.calls.aiEvaluations).toBe(1);
  });
});

describe('TikTok Studio tour', () => {
  it('presses Got it on every tooltip step before writing the caption', async () => {
    const page = fakePage({ tourSteps: 2 });
    await run(page);
    expect(page.calls.pressed).toEqual(['Got it', 'Got it']);
    expect(page.calls.editorClicked).toBe(true);
    expect(page.calls.editorClickedUnderTour).toBe(false);
  });

  it('waits for a tour that mounts after the caption editor appears', async () => {
    const page = fakePage({ tourSteps: 1, late: true });
    await run(page);
    expect(page.calls.pressed).toEqual(['Got it']);
    expect(page.calls.editorClickedUnderTour).toBe(false);
  });

  it('presses Skip when the step has no Got it', async () => {
    const page = fakePage({ tourSteps: 1, buttons: ['Skip'] });
    await run(page);
    expect(page.calls.pressed).toEqual(['Skip']);
    expect(page.calls.editorClickedUnderTour).toBe(false);
  });

  it('falls back to Escape when the tooltip has neither button', async () => {
    const page = fakePage({ tourSteps: 1, buttons: [], escape: true });
    await run(page);
    expect(page.calls.pressed).toEqual([]);
    expect(page.calls.escapes).toBe(2); // the tour's, then the hashtag popup's after the caption
    expect(page.calls.editorClickedUnderTour).toBe(false);
  });

  it("only presses the tooltip's own buttons", async () => {
    const page = fakePage({ tourSteps: 1, buttons: [], escape: true });
    await run(page);
    expect([...page.calls.buttonSelectors]).toEqual(['.__floater button, .react-joyride__tooltip button']);
  });

  it('goes straight on when there is no tour', async () => {
    const page = fakePage();
    await run(page);
    expect(page.calls.pressed).toEqual([]);
    expect(page.calls.escapes).toBe(1); // only the hashtag-popup Escape after the caption
  });

  it('names the tooltip instead of timing out on the caption when it will not close', async () => {
    const page = fakePage({ tourSteps: 1, buttons: [], escape: false });
    await expect(tiktokAdapter.prepare(page, payload)).rejects.toThrow(/close the Studio tour.*onboarding tooltip/);
    expect(page.calls.escapes).toBe(5);
    expect(page.calls.editorClicked).toBe(false);
  });
});

function makeContentRow({ href, caption, createdAt = null, timeAttr = 'datetime' }) {
  const link = {
    tagName: 'A',
    href,
    getAttribute: (name) => (name === 'href' ? href : null),
    innerText: 'Watch',
    textContent: 'Watch',
    parentElement: null,
  };
  const timeEl = createdAt != null && timeAttr === 'datetime'
    ? {
      tagName: 'TIME',
      getAttribute: (name) => (name === 'datetime' ? String(createdAt) : null),
    }
    : null;
  const row = {
    tagName: 'TR',
    getAttribute: (name) => {
      if (name === 'role') return 'row';
      if (createdAt != null && timeAttr !== 'datetime' && name === timeAttr) return String(createdAt);
      return null;
    },
    innerText: `Watch ${caption}`,
    textContent: `Watch ${caption}`,
    querySelector: (sel) => (timeEl && sel.includes('time[datetime]') ? timeEl : null),
    querySelectorAll: (sel) => (sel === 'a[href*="/video/"]' ? [link] : []),
    parentElement: null,
  };
  link.parentElement = row;
  return { row, link };
}

function submitPage({
  initialPosts = [],
  delayedPost = null,
  delayMs = 2000,
  toastText = '',
  responses = [],
  contentUrl = 'https://www.tiktok.com/tiktokstudio/content',
  siblingTabs = [],
} = {}) {
  let postedAt = null;
  const listeners = new Map();
  const page = {
    listenerCount: (event) => (listeners.get(event) || new Set()).size,
    url: () => contentUrl,
    ...(siblingTabs.length ? { context: () => ({ pages: () => [page, ...siblingTabs] }) } : {}),
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off: (event, fn) => {
      listeners.get(event)?.delete(fn);
    },
    waitForURL: async () => {},
    evaluate: async (fn, arg) => {
      if (Array.isArray(arg) && arg[1] === 'Post') {
        postedAt = Date.now();
        for (const res of responses) {
          for (const listener of listeners.get('response') || []) {
            listener({
              url: () => res.url || 'https://www.tiktok.com/api/v1/web/project/post/',
              status: () => res.status ?? 200,
              ok: () => (res.status ?? 200) >= 200 && (res.status ?? 200) < 300,
              request: () => ({ method: () => res.method || 'POST' }),
              json: async () => res.body,
            });
          }
        }
        return true;
      }
      const posts = [...initialPosts];
      if (delayedPost && postedAt != null && Date.now() >= postedAt + delayMs) {
        const materialized = typeof delayedPost === 'function' ? delayedPost(postedAt) : delayedPost;
        posts.unshift(materialized);
      }
      const rows = posts.map(makeContentRow);
      const tbody = {
        tagName: 'TBODY',
        innerText: rows.map((r) => r.row.innerText).join('\n'),
        querySelectorAll: (sel) => (sel === 'a[href*="/video/"]' ? rows.map((r) => r.link) : []),
        parentElement: {
          tagName: 'MAIN',
          innerText: `${toastText}\n${rows.map((r) => r.row.innerText).join('\n')}`,
          querySelectorAll: (sel) => (sel === 'a[href*="/video/"]' ? rows.map((r) => r.link) : []),
          parentElement: null,
        },
      };
      for (const entry of rows) entry.row.parentElement = tbody;
      globalThis.document = {
        body: { tagName: 'BODY' },
        documentElement: { tagName: 'HTML' },
        querySelectorAll: (sel) => (sel === 'a[href*="/video/"]' ? rows.map((r) => r.link) : []),
      };
      return fn(arg);
    },
  };
  return page;
}

describe('TikTok submit post identity', () => {
  beforeEach(() => {
    timerState.now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => timerState.now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete globalThis.document;
  });

  it('returns null for manual verification instead of an old post with an identical caption when no freshness evidence exists', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, { caption });
    expect(result).toEqual({ url: null });
    expect(page.listenerCount('response')).toBe(0);
  });

  it('returns null instead of an old post sharing the first 40 caption characters when no freshness evidence exists', async () => {
    const prefix = 'Night Drive official master release cut version';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption: `${prefix} A` }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption: `${prefix} B` },
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, { caption: `${prefix} B` });
    expect(result).toEqual({ url: null });
  });

  it('waits for the fresh post when the publish response supplies a provider-issued item ID, even with an identical caption', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'GET', url: 'https://www.tiktok.com/api/v1/item_list/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { data: { item_id: '222222' } } },
      ],
    });
    const result = await tiktokAdapter.submit(page, { caption });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
    expect(page.listenerCount('response')).toBe(0);
  });

  it('waits for the fresh post by excluding pre-submit row IDs when explicitly marked complete, even with an identical caption', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, {
      caption: `${caption}\nSecond line`,
      preSubmitVideoIds: ['https://www.tiktok.com/@me/video/111111'],
      preSubmitVideoIdsComplete: true,
    });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('treats legacy preSubmitVideoIds without explicit preSubmitVideoIdsComplete: true strictly as known exclusions', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const omittedCompletePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(omittedCompletePage, {
      caption,
      preSubmitVideoIds: ['111111'],
    })).toEqual({ url: null });

    const falseCompletePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(falseCompletePage, {
      caption,
      preSubmitVideoIds: ['111111'],
      preSubmitVideoIdsComplete: false,
    })).toEqual({ url: null });
  });

  it('waits for the fresh post using row creation timestamp evidence, ignoring an older post with an identical caption', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{
        href: 'https://www.tiktok.com/@me/video/111111',
        caption,
        createdAt: new Date(timerState.now - 3_600_000).toISOString(),
      }],
      delayedPost: (postedAt) => ({
        href: 'https://www.tiktok.com/@me/video/222222',
        caption,
        createdAt: new Date(postedAt + 2000).toISOString(),
      }),
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, { caption });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('supports numeric epoch creation attributes on content rows', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{
        href: 'https://www.tiktok.com/@me/video/111111',
        caption,
        createdAt: Math.floor((timerState.now - 600_000) / 1000),
        timeAttr: 'data-create-time',
      }],
      delayedPost: (postedAt) => ({
        href: 'https://www.tiktok.com/@me/video/222222',
        caption,
        createdAt: Math.floor((postedAt + 2000) / 1000),
        timeAttr: 'data-create-time',
      }),
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, { caption });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('returns null instead of an older /video/ link when no caption or provider identity is provided', async () => {
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption: 'Older released track' }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption: 'Night Drive official cut' },
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page);
    expect(result).toEqual({ url: null });
  });

  it('returns null rather than an older /video/ link if the new submission never appears, even when a toast mentions the caption', async () => {
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption: 'Older released track' }],
      toastText: 'Uploading Night Drive official cut',
    });
    const result = await tiktokAdapter.submit(page, {
      caption: 'Night Drive official cut',
      preSubmitVideoIds: ['111111'],
      preSubmitVideoIdsComplete: true,
    });
    expect(result).toEqual({ url: null });
  });

  it('ignores an unrelated TikTok analytics POST carrying an old item_id before the actual publish response', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/analytics/event/', status: 200, body: { item_id: '111111' } },
        { method: 'POST', url: 'https://analytics.tiktok.com/api/v1/web/project/post/', status: 200, body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', status: 200, body: { status_code: 0, data: { item_id: '222222' } } },
      ],
    });
    const result = await tiktokAdapter.submit(page, {
      caption,
      preSubmitVideoIds: ['111111'],
    });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('rejects non-HTTPS, spoofed-host, and non-publish POST responses', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'POST', url: 'http://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://evil-tiktok.com/api/v1/web/project/post/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://attacker.example/api/v1/web/project/post/?next=tiktok.com', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/analytics/event/', body: { item_id: '111111' } },
      ],
    });
    const result = await tiktokAdapter.submit(page, { caption });
    expect(result).toEqual({ url: null });
  });

  it('rejects baseline IDs even when echoed by a verified publish endpoint response', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '222222' } },
      ],
    });
    const result = await tiktokAdapter.submit(page, {
      caption,
      preSubmitVideoIds: ['111111'],
    });
    expect(result).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('never returns arbitrary URLs from publish responses when no verified content row matches', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '222222', share_url: 'https://evil.example/video/222222' } },
      ],
    });
    const result = await tiktokAdapter.submit(page, {
      caption,
      preSubmitVideoIds: ['111111'],
    });
    expect(result).toEqual({ url: null });
  });

  it('returns null for manual verification when publish responses or content rows are ambiguous', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const ambiguousResponsesPage = submitPage({
      initialPosts: [{ href: 'https://www.tiktok.com/@me/video/111111', caption }],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '222222' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '333333' } },
      ],
    });
    expect(await tiktokAdapter.submit(ambiguousResponsesPage, {
      caption,
      preSubmitVideoIds: ['111111'],
    })).toEqual({ url: null });

    const ambiguousRowsPage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/222222', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
    });
    expect(await tiktokAdapter.submit(ambiguousRowsPage, {
      caption,
      preSubmitVideoIds: ['111111'],
      preSubmitVideoIdsComplete: true,
    })).toEqual({ url: null });
  });

  it('does not treat partial existingUrls exclusions as a complete baseline when another old same-caption post exists', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const page = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    const result = await tiktokAdapter.submit(page, {
      caption,
      existingUrls: ['https://www.tiktok.com/@me/video/111111'],
    });
    expect(result).toEqual({ url: null });
  });

  it('still accepts the fresh post with partial existingUrls when corroborated by a publish response or creation timestamp', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const responsePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '222222' } },
      ],
    });
    expect(await tiktokAdapter.submit(responsePage, {
      caption,
      existingUrls: ['https://www.tiktok.com/@me/video/111111'],
    })).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });

    const timestampPage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: (postedAt) => ({
        href: 'https://www.tiktok.com/@me/video/222222',
        caption,
        createdAt: new Date(postedAt + 2000).toISOString(),
      }),
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(timestampPage, {
      caption,
      existingUrls: ['https://www.tiktok.com/@me/video/111111'],
    })).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });
  });

  it('requires a genuinely complete preSubmitSnapshot and returns null for incomplete or corrupt snapshots', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const completePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(completePage, {
      caption,
      preSubmitSnapshot: { complete: true, ids: ['111111', '333333'] },
    })).toEqual({ url: 'https://www.tiktok.com/@me/video/222222' });

    const incompletePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(incompletePage, {
      caption,
      preSubmitSnapshot: { complete: false, ids: ['111111'] },
    })).toEqual({ url: null });

    const corruptPage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
    });
    expect(await tiktokAdapter.submit(corruptPage, {
      caption,
      preSubmitSnapshot: { complete: true, ids: ['111111', 'not-a-video-id'] },
    })).toEqual({ url: null });
  });

  it('treats open sibling TikTok Studio content tabs as known exclusions rather than a complete baseline', async () => {
    const caption = 'Night Drive official cut #synthwave';
    const staleSiblingTab = {
      url: () => 'https://www.tiktok.com/tiktokstudio/content',
      evaluate: async () => ['https://www.tiktok.com/@me/video/111111'],
    };
    const noEvidencePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      siblingTabs: [staleSiblingTab],
    });
    expect(await tiktokAdapter.submit(noEvidencePage, { caption })).toEqual({ url: null });

    const failedSiblingTab = {
      url: () => 'https://www.tiktok.com/tiktokstudio/content',
      evaluate: async () => { throw new Error('detached'); },
    };
    const failedSiblingPage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      siblingTabs: [failedSiblingTab],
    });
    expect(await tiktokAdapter.submit(failedSiblingPage, { caption })).toEqual({ url: null });

    const echoedResponsePage = submitPage({
      initialPosts: [
        { href: 'https://www.tiktok.com/@me/video/111111', caption },
        { href: 'https://www.tiktok.com/@me/video/333333', caption },
      ],
      delayedPost: { href: 'https://www.tiktok.com/@me/video/222222', caption },
      delayMs: 2000,
      siblingTabs: [staleSiblingTab],
      responses: [
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '111111' } },
        { method: 'POST', url: 'https://www.tiktok.com/api/v1/web/project/post/', body: { item_id: '222222' } },
      ],
    });
    expect(await tiktokAdapter.submit(echoedResponsePage, { caption })).toEqual({
      url: 'https://www.tiktok.com/@me/video/222222',
    });
  });
});
