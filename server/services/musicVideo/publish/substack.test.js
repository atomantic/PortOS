/**
 * Substack adapter order: the video URL is pasted alone (so Substack can turn
 * it into an embed), then the body goes after it without clicking the
 * editor, whose middle is the embed by then.
 */
import { describe, expect, it } from 'vitest';
import { substackAdapter } from './substack.js';

function fakePage({ embedded = true, url = 'https://example.substack.com/publish/post' } = {}) {
  const log = [];
  const values = new Map();
  const element = (sel) => ({
    first: () => element(sel),
    filter: () => element(sel),
    count: async () => 1,
    waitFor: async () => {},
    fill: async (value) => { values.set(sel, value); log.push(['fill', sel, value]); },
    inputValue: async () => values.get(sel),
    evaluate: async (_fn, value) => { values.set(sel, value); log.push(['paste', value]); },
    innerText: async () => values.get(sel) || '',
    click: async () => { log.push(['click', sel]); },
  });
  const page = {
    log,
    goto: async (to) => { log.push(['goto', to]); },
    url: () => url,
    waitForFunction: async () => { if (!embedded) throw new Error('timeout'); },
    locator: (sel) => element(sel),
    keyboard: { press: async (key) => { log.push(['press', key]); } },
    // pasteText passes [selector, text]; focus and the embed check pass the selector alone.
    evaluate: async (_fn, arg) => {
      if (Array.isArray(arg)) { log.push(['paste', arg[1]]); return true; }
      log.push(['evaluate']);
      return embedded;
    },
  };
  return page;
}

const payload = { publication: 'example.substack.com', title: 'Example Song', subtitle: 'A line', body: 'Para one\n\nPara two', videoUrl: 'https://youtu.be/abc' };

describe('Substack adapter', () => {
  it('pastes the video alone, then writes the body at the end without clicking the embed', async () => {
    const page = fakePage();
    const summary = await substackAdapter.prepare(page, payload);
    expect(page.log[0]).toEqual(['goto', 'https://example.substack.com/publish/post?type=newsletter']);
    const pastes = page.log.filter(([kind]) => kind === 'paste').map(([, text]) => text);
    expect(pastes).toEqual(['https://youtu.be/abc', 'Para one\n\nPara two']);
    const afterVideo = page.log.slice(page.log.findIndex(([kind, text]) => kind === 'paste' && text === payload.videoUrl) + 1);
    expect(afterVideo.some(([kind]) => kind === 'click')).toBe(false);
    expect(afterVideo.filter(([kind]) => kind === 'press').map(([, key]) => key)).toEqual(['ControlOrMeta+End', 'Enter']);
    expect(summary).toMatchObject({ publication: 'example.substack.com', title: 'Example Song', video: 'Embedded: https://youtu.be/abc' });
  });

  it('says when the link stayed plain text, and asks for sign-in when Substack redirects', async () => {
    await expect(substackAdapter.prepare(fakePage({ embedded: false }), payload)).resolves.toMatchObject({ video: 'Link (not embedded): https://youtu.be/abc' });
    await expect(substackAdapter.prepare(fakePage({ url: 'https://substack.com/sign-in?redirect=x' }), payload)).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
  });
});

describe('native Substack video draft', () => {
  function nativePage({ url = 'https://example.substack.com/publish', trusted = true, titleFails = false, chooserFails = false, changedDraft = false } = {}) {
    let currentUrl = url;
    const page = fakePage({ url });
    page.url = () => currentUrl;
    const control = (name) => ({
      first: () => control(name), or: () => control(name), filter: () => control(name), count: async () => 1,
      waitFor: async () => { if (chooserFails && name === 'Choose a video or audio file to upload') throw new Error('missing upload control'); },
      click: async () => {
        page.log.push(['click', name]);
        if (name === 'Video') currentUrl += '/post/123?mediaType=video';
      },
    });
    page.getByRole = (_role, { name }) => control(name);
    page.getByText = control;
    page.waitForEvent = async (event) => {
      page.log.push([event]);
      if (changedDraft) currentUrl = currentUrl.replace('/post/123', '/post/456');
      return {
        element: () => ({ evaluate: async () => trusted }),
        setFiles: async (path) => page.log.push(['file', path]),
      };
    };
    if (titleFails) {
      page.locator = () => ({ filter: () => ({ first: () => ({ waitFor: async () => { throw new Error('missing title'); } }) }) });
    }
    return page;
  }
  const videoPayload = { ...payload, substackFormat: 'video', video: { name: 'master.mp4', path: '/test/master.mp4' } };
  it('follows Create, Video, native uploader and only fills a draft', async () => {
    const page = nativePage();
    expect(await substackAdapter.prepare(page, videoPayload)).toMatchObject({ video: 'Native video selected: master.mp4' });
    expect(page.log.filter(([type]) => type === 'click').slice(0, 3)).toEqual([['click', 'Create'], ['click', 'Video'], ['click', 'Choose a video or audio file to upload']]);
    expect(page.log).toContainEqual(['file', '/test/master.mp4']);
    expect(page.log.filter(([type]) => type === 'paste')).toEqual([['paste', payload.body]]);
  });
  it('refuses redirects, embedded file pickers and preserves partial uploads', async () => {
    const redirect = nativePage({ url: 'https://other.substack.com/publish' });
    await expect(substackAdapter.prepare(redirect, videoPayload)).rejects.toMatchObject({ code: 'PUBLISH_WRONG_ACCOUNT' });
    const embedded = nativePage({ trusted: false });
    await expect(substackAdapter.prepare(embedded, videoPayload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL', context: { cause: 'PUBLISH_WRONG_ACCOUNT', uploaded: false } });
    expect(embedded.log.some(([type]) => type === 'file')).toBe(false);
    await expect(substackAdapter.prepare(nativePage({ titleFails: true }), videoPayload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL', context: { uploaded: true } });
    const beforeUpload = nativePage({ chooserFails: true });
    await expect(substackAdapter.prepare(beforeUpload, videoPayload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL', context: { uploaded: false } });
    expect(beforeUpload.log.some(([type]) => type === 'file')).toBe(false);
    const navigated = nativePage({ changedDraft: true });
    await expect(substackAdapter.prepare(navigated, videoPayload)).rejects.toMatchObject({ code: 'PUBLISH_PARTIAL_FILL', context: { cause: 'PUBLISH_WRONG_ACCOUNT', uploaded: false } });
    expect(navigated.log.some(([type]) => type === 'file')).toBe(false);
  });
});
