/**
 * YouTube and Shorts adapters: login detection, the disclosures Studio
 * requires, the soft captions fallback, Public visibility and link
 * normalization. Driven by a fake page, no Chromium.
 */
import { describe, expect, it } from 'vitest';
import { shortsAdapter, youtubeAdapter } from './youtube.js';

function fakePage({ url = 'https://studio.youtube.com/', captionsInput = false, link = null, thumbnailInput = false, published = true, radioChecked = true, aiYesState = false, aiClickSticks = true, menuOpensOnClick = 1, panelsSlow = false, category = 'Music' } = {}) {
  const log = [];
  let menuClicks = 0;
  let aiSelection = aiYesState === true ? 'yes' : null;
  let visibilityWaits = 0;
  const element = (sel, name) => {
    const el = {
      first: () => el,
      last: () => el,
      filter: (opts) => element(sel, String(opts?.hasText ?? name)),
      locator: (child) => element(`${sel} ${child}`, name),
      count: async () => {
        if (/captions-file-loader|caption i|\.srt/.test(sel)) return captionsInput ? 1 : 0;
        if (/file-loader\[accept\*=image\]/.test(sel)) return thumbnailInput ? 1 : 0;
        return 1;
      },
      isVisible: async () => false,
      waitFor: async (opts) => { if (panelsSlow && opts?.state === 'visible' && /PUBLIC|UNLISTED/.test(sel) && ++visibilityWaits < 2) throw new Error('Timeout'); },
      click: async () => { log.push(['click', sel]); if (aiClickSticks && /VIDEO_HAS_ALTERED_CONTENT_(YES|NO)/.test(sel)) aiSelection = sel.includes('_YES') ? 'yes' : 'no'; },
      setInputFiles: async (path) => { log.push(['setFiles', sel, path]); },
      evaluate: async () => /VIDEO_HAS_ALTERED_CONTENT_YES/.test(sel) ? (aiSelection ? aiSelection === 'yes' : aiYesState)
        : /VIDEO_HAS_ALTERED_CONTENT_NO/.test(sel) ? aiSelection === 'no' : radioChecked,
    };
    return el;
  };
  return {
    log,
    url: () => url,
    goto: async (to) => { log.push(['goto', to]); },
    keyboard: { press: async (key) => { log.push(['press', key]); }, insertText: async (text) => { log.push(['type', text]); } },
    locator: (sel) => element(sel),
    evaluate: async (_fn, arg) => {
      if (typeof arg === 'string' && arg.includes('category')) { menuClicks += 1; log.push(['openMenu']); return undefined; }
      if (arg === category) return true;
      if (typeof arg === 'string' && arg.startsWith('(https?')) return link;
      return undefined;
    },
    waitForFunction: async (_fn, arg) => {
      if (arg === category) { if (menuClicks < menuOpensOnClick) throw new Error('Timeout'); return; }
      if (!published) throw new Error('timeout');
    },
  };
}

const payload = { title: 'Song', description: 'About', video: { path: '/v/song.mp4' }, tags: ['a', 'b'], category: 'Music' };
const clicked = (page) => page.log.filter(([kind]) => kind === 'click').map(([, sel]) => sel);

describe.each([['YouTube', youtubeAdapter], ['YouTube Shorts', shortsAdapter]])('%s adapter', (label, adapter) => {
  it('is labelled for its platform', () => {
    expect(adapter.label).toBe(label);
  });

  it('asks for sign-in when the upload page redirects to Google accounts', async () => {
    const page = fakePage({ url: 'https://accounts.google.com/signin' });
    await expect(adapter.prepare(page, payload)).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED', context: { platform: label } });
    expect(page.log.some(([kind]) => kind === 'setFiles')).toBe(false);
  });

  it('does not touch either AI disclosure radio by default and picks Public', async () => {
    const page = fakePage();
    await adapter.prepare(page, payload);
    const hits = clicked(page).join('\n');
    expect(hits).toContain('VIDEO_MADE_FOR_KIDS_NOT_MFK');
    expect(hits).toContain('VIDEO_PAID_PRODUCT_PLACEMENT_NO');
    expect(hits).not.toContain('VIDEO_HAS_ALTERED_CONTENT');
    expect(hits).toContain('name=PUBLIC');
    expect(hits).not.toContain('#done-button');
    expect(page.log).toContainEqual(['setFiles', 'input[type=file][name=Filedata]', '/v/song.mp4']);
  });

  it.each(['yes', 'no'])('sets only the requested AI disclosure (%s)', async (youtubeAiDisclosure) => {
    const page = fakePage();
    await adapter.prepare(page, { ...payload, youtubeAiDisclosure });
    expect(clicked(page).filter((sel) => sel.includes('VIDEO_HAS_ALTERED_CONTENT'))).toEqual([
      `tp-yt-paper-radio-button[name=VIDEO_HAS_ALTERED_CONTENT_${youtubeAiDisclosure.toUpperCase()}]`,
    ]);
  });

  it.each([true, null])('leaves an existing affirmative or unknown AI state untouched (%s)', async aiYesState => {
    const page = fakePage({ aiYesState });
    const summary = await adapter.prepare(page, { ...payload, youtubeAiDisclosure: 'no' });
    expect(clicked(page).filter(sel => sel.includes('VIDEO_HAS_ALTERED_CONTENT'))).toEqual([]);
    expect(summary).toMatchObject({ aiDisclosureNeedsReview: true, aiDisclosure: expect.stringMatching(/left unchanged/) });
  });

  it.each(['yes', 'no'])('requires review if the explicit %s choice does not stick', async youtubeAiDisclosure => {
    const page = fakePage({ aiClickSticks: false });
    const summary = await adapter.prepare(page, { ...payload, youtubeAiDisclosure });
    expect(summary.aiDisclosureNeedsReview).toBe(true);
  });

  it('fails the draft when the selected disclosure radio is missing', async () => {
    const page = fakePage();
    const base = page.locator;
    page.locator = (sel) => {
      const el = base(sel);
      if (/ALTERED_CONTENT/.test(sel)) el.click = async () => { throw new Error('Timeout 60000ms exceeded'); };
      return el;
    };
    await expect(adapter.prepare(page, { ...payload, youtubeAiDisclosure: 'yes' })).rejects.toThrow(/set AI disclosure to yes/);
  });

  it.each([['Film & Animation'], ['Music']])('sets the %s category from the payload', async (category) => {
    const page = fakePage({ category });
    await adapter.prepare(page, { ...payload, category });
    expect(page.log).toContainEqual(['openMenu']);
  });

  it('leaves the channel category alone when the payload names none', async () => {
    const { category, ...withoutCategory } = payload;
    const page = fakePage();
    await adapter.prepare(page, withoutCategory);
    expect(page.log.some(([kind]) => kind === 'openMenu')).toBe(false);
    expect(page.log).toContainEqual(['setFiles', 'input[type=file][name=Filedata]', '/v/song.mp4']);
  });

  it('waits for a slow category menu and reopens it once when it never shows', async () => {
    const reopened = fakePage({ menuOpensOnClick: 2 });
    await adapter.prepare(reopened, payload);
    expect(reopened.log.filter(([kind]) => kind === 'openMenu')).toHaveLength(2);
    expect(reopened.log).toContainEqual(['press', 'Escape']);
    const never = fakePage({ menuOpensOnClick: 3 });
    await expect(adapter.prepare(never, payload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL' });
    expect(never.log.filter(([kind]) => kind === 'openMenu')).toHaveLength(2);
  });

  it('presses Next again until the Visibility options show instead of sleeping', async () => {
    const page = fakePage({ panelsSlow: true });
    await adapter.prepare(page, payload);
    expect(clicked(page).filter((sel) => sel === '#next-button')).toHaveLength(3);
  });

  it('says a Private draft exists when the fill fails after the upload', async () => {
    const page = fakePage();
    const base = page.locator;
    page.locator = (sel) => {
      const el = base(sel);
      if (/NOT_MFK/.test(sel)) el.click = async () => { throw new Error('no such radio'); };
      return el;
    };
    await expect(adapter.prepare(page, payload)).rejects.toMatchObject({
      status: 409, code: 'PUBLISH_PARTIAL_FILL', context: { uploaded: true },
      message: expect.stringMatching(/^The video was uploaded to YouTube as a Private draft\. Finish it in the open tab, or delete it in Studio before filling again\./),
    });
  });

  it('does not claim an upload when the failure comes before the file lands', async () => {
    const page = fakePage();
    page.locator = (sel) => ({ count: async () => 1, first: () => ({ setInputFiles: async () => { throw new Error('no input'); } }), sel });
    await expect(adapter.prepare(page, payload)).rejects.toMatchObject({ code: 'PUBLISH_STEP_FAILED' });
  });

  it('tells the director to delete the Private draft when the tab closed after the upload', async () => {
    const page = fakePage();
    const base = page.locator;
    page.locator = (sel) => {
      const el = base(sel);
      if (/NOT_MFK/.test(sel)) el.click = async () => { throw new Error('Target page, context or browser has been closed'); };
      return el;
    };
    await expect(adapter.prepare(page, payload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL', message: expect.stringContaining('Delete it in Studio before filling again.') });
  });

  it('leaves captions for the director when Studio shows no subtitles control', async () => {
    const summary = await adapter.prepare(fakePage(), { ...payload, captions: { path: '/v/lyrics.srt' } });
    expect(summary.captions).toBe(false);
    expect(summary.leftForYou).toEqual(['lyric captions (upload the subtitles file in Video elements)']);
  });

  it('uploads captions through the file input when it is present', async () => {
    const page = fakePage({ captionsInput: true });
    const summary = await adapter.prepare(page, { ...payload, captions: { path: '/v/lyrics.srt' } });
    expect(summary.captions).toBe(true);
    expect(summary.leftForYou).toBeUndefined();
    expect(page.log.some(([kind, , path]) => kind === 'setFiles' && path === '/v/lyrics.srt')).toBe(true);
  });

  it('adds no left-for-you notes when no captions were requested', async () => {
    const summary = await adapter.prepare(fakePage(), payload);
    expect(summary).not.toHaveProperty('leftForYou');
  });

  it('uploads a thumbnail only when the channel offers the input', async () => {
    expect((await adapter.prepare(fakePage({ thumbnailInput: true }), { ...payload, thumbnail: { path: '/v/t.png' } })).thumbnail).toBe(true);
    expect((await adapter.prepare(fakePage(), { ...payload, thumbnail: { path: '/v/t.png' } })).thumbnail).toBe(false);
  });

  it('adds a scheme to a scheme-less Shorts link and keeps a full one', async () => {
    expect((await adapter.prepare(fakePage({ link: 'youtube.com/shorts/abc_123' }), payload)).link).toBe('https://youtube.com/shorts/abc_123');
    expect((await adapter.prepare(fakePage({ link: 'https://youtu.be/abc' }), payload)).link).toBe('https://youtu.be/abc');
    expect((await adapter.prepare(fakePage({ link: null }), payload)).link).toBeNull();
  });

  it('publishes only on submit and resolves the normalized link', async () => {
    const page = fakePage({ link: 'youtube.com/shorts/xyz' });
    await expect(adapter.submit(page)).resolves.toEqual({ url: 'https://youtube.com/shorts/xyz' });
    expect(clicked(page)).toEqual(['#done-button']);
  });

  it('reports a failed publish confirmation as a step failure', async () => {
    await expect(adapter.submit(fakePage({ published: false }))).rejects.toThrow(/confirm it published/);
  });
});

describe('YouTube Unlisted upload', () => {
  it('picks Unlisted, confirms it stayed selected, and never touches Public', async () => {
    const page = fakePage({ link: 'youtu.be/abc123' });
    const summary = await youtubeAdapter.prepare(page, { ...payload, visibility: 'unlisted' });
    expect(clicked(page)).toContain('tp-yt-paper-radio-button[name=UNLISTED]');
    expect(clicked(page)).not.toContain('tp-yt-paper-radio-button[name=PUBLIC]');
    expect(summary).toMatchObject({ visibility: 'unlisted', link: 'https://youtu.be/abc123' });
  });

  it('refuses before Save when Unlisted did not stay selected', async () => {
    const page = fakePage({ radioChecked: false });
    await expect(youtubeAdapter.prepare(page, { ...payload, visibility: 'unlisted' })).rejects.toThrow(/Unlisted/);
  });
});
