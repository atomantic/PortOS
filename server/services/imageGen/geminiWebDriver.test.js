import { writeFile } from 'fs/promises';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/fileCore.js', async () => ({
  ...(await vi.importActual('../../lib/fileCore.js')),
  sleep: vi.fn(async () => {}),
}));

const {
  checkPortosBrowserReady,
  closeGeminiWebImageSession,
  geminiWebImageKeepsTab,
  renderOnGeminiWebImage,
} = await import('./geminiWebDriver.js');

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function fakeGeminiImage({
  signInVisible = false,
  toolDisabled = false,
  consent = false,
  retryButton = true,
  fullSize = false,
  url = 'https://gemini.google.com/app',
  answers = [],
  download = { status: 200, type: 'image/png', bytes: PNG_HEADER },
} = {}) {
  const log = { clicks: [], files: null, typed: '', closed: false, front: 0, tabs: 0, gotos: 0, fetches: [] };
  let chooserResolve;
  let chooserReject;
  const chooserEvent = new Promise((resolve, reject) => {
    chooserResolve = resolve;
    chooserReject = reject;
  });
  chooserEvent.catch(() => {});

  let downloadPath;
  const cdpListeners = {};
  const cdp = {
    on: (event, listener) => { cdpListeners[event] = listener; },
    send: async (method, options) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'gemini-frame' } } };
      if (options?.downloadPath) downloadPath = options.downloadPath;
      if (options?.behavior === 'default') log.downloadReset = true;
      return {};
    },
    detach: async () => {},
  };
  const makeControl = (name) => ({
    filter: () => makeControl(name),
    or: () => makeControl(name),
    first: () => makeControl(name),
    waitFor: async () => {
      if (name === 'dialog' && !consent) await new Promise(() => {});
    },
    count: async () => {
      if (name === 'full-size') return fullSize ? 1 : 0;
      if (name === 'signin') return signInVisible ? 1 : 0;
      return 0;
    },
    isDisabled: async () => name === 'create-image' && toolDisabled,
    getAttribute: async (attr) => {
      if (attr === 'aria-disabled' && name === 'create-image') return toolDisabled ? 'true' : 'false';
      return 'false';
    },
    click: async () => {
      log.clicks.push(name);
      if (name === 'full-size') {
        cdpListeners['Browser.downloadWillBegin']({ guid: 'unrelated', frameId: 'another-tab' });
        await writeFile(join(downloadPath, 'unrelated'), Buffer.from('unrelated'));
        cdpListeners['Browser.downloadProgress']({ guid: 'unrelated', state: 'completed' });
        cdpListeners['Browser.downloadWillBegin']({ guid: 'expected', frameId: 'gemini-frame' });
        await writeFile(join(downloadPath, 'expected'), PNG_HEADER);
        cdpListeners['Browser.downloadProgress']({ guid: 'expected', state: 'completed' });
      }
      if (name === 'uploader' && !consent) {
        chooserResolve({
          setFiles: async (files) => { log.files = files; },
        });
      }
    },
  });

  const retry = {
    filter: () => retry,
    first: () => retry,
    count: async () => (retryButton ? 1 : 0),
    click: async () => { log.clicks.push('Retry'); },
  };
  const latestAnswer = {
    count: async () => 1,
    getByRole: (role, { name } = {}) => (role === 'button' && name?.test?.('Retry') ? retry : makeControl(name?.test?.('Download full size image') ? 'full-size' : String(name))),
    evaluate: async () => {},
  };

  const page = {
    goto: async () => { log.gotos += 1; },
    url: () => url,
    isClosed: () => log.closed,
    locator: () => ({ last: () => latestAnswer }),
    getByRole: (role, { name } = {}) => {
      if (role === 'dialog') return makeControl('dialog');
      if (role === 'link' && /Sign in/i.test(String(name))) return makeControl('signin');
      if (role === 'menuitemcheckbox' && /Create image/i.test(String(name))) return makeControl('create-image');
      if (role === 'menuitem' && /Upload files/i.test(String(name))) return makeControl('uploader');
      return makeControl(String(name));
    },
    waitForEvent: () => chooserEvent,
    keyboard: {
      insertText: async (text) => { log.typed = text; },
      press: async () => {},
    },
    evaluate: async () => answers.shift() ?? { responded: false },
    bringToFront: async () => { log.front += 1; },
    close: async () => {
      log.closed = true;
      chooserReject(new Error('Target page has been closed'));
    },
  };

  const context = {
    newPage: async () => { log.tabs += 1; return page; },
    ...(fullSize ? { newCDPSession: async () => cdp } : {}),
    request: {
      get: async (url, options) => {
        log.fetches.push({ url, options });
        return {
          ok: () => download.status === 200,
          status: () => download.status,
          headers: () => ({ 'content-type': download.type }),
          body: async () => download.bytes,
        };
      },
    },
  };

  return {
    log,
    connect: async () => ({ browser: { close: async () => {} }, context }),
  };
}

describe('geminiWebDriver (imageGen)', () => {
  it('checks PortOS Browser health without opening a tab', async () => {
    const ok = await checkPortosBrowserReady({
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'healthy' }) }),
    });
    expect(ok).toEqual({ ok: true });

    const down = await checkPortosBrowserReady({
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    expect(down.ok).toBe(false);
    expect(down.reason).toContain('PortOS Browser is not running');
  });

  it('enables Create image, attaches files, sends prompt, downloads image, and closes tab', async () => {
    const { log, connect } = fakeGeminiImage({
      answers: [
        { responded: true, imageUrl: 'https://lh3.googleusercontent.com/img.png', text: '', finished: true },
      ],
    });
    const res = await renderOnGeminiWebImage({
      prompt: 'neon city street',
      files: ['/tmp/ref.png'],
      deadline: Date.now() + 60_000,
      connect,
    });
    expect(res.bytes.equals(PNG_HEADER)).toBe(true);
    expect(res.chatUrl).toBe('https://gemini.google.com/app');
    expect(log.clicks).toContain('Upload & tools');
    expect(log.clicks).toContain('create-image');
    expect(log.clicks).toContain('Send message');
    expect(log.files).toEqual(['/tmp/ref.png']);
    expect(log.typed).toBe('neon city street');
    expect(log.fetches[0].options.maxRedirects).toBe(0);
    expect(log.closed).toBe(true);
  });

  it('downloads the full-size file from the Gemini tab, not a concurrent download', async () => {
    const { log, connect } = fakeGeminiImage({
      fullSize: true,
      answers: [{ responded: true, imageUrl: 'https://lh3.googleusercontent.com/preview.png', text: '', finished: true }],
    });
    const { bytes } = await renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    });
    expect(bytes).toEqual(PNG_HEADER);
    expect(log.fetches).toEqual([]);
    expect(log.downloadReset).toBe(true);
  });

  it('does not fetch an image source outside the Gemini download hosts', async () => {
    const { log, connect } = fakeGeminiImage({
      answers: [{ responded: true, imageUrl: 'https://example.test/generated.png', text: '', finished: true }],
    });
    await expect(renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_DOWNLOAD_FAILED' });
    expect(log.fetches).toEqual([]);
    expect(log.closed).toBe(false);
  });

  it('throws PUBLISH_LOGIN_REQUIRED and keeps the tab open when signed out', async () => {
    const { log, connect } = fakeGeminiImage({ signInVisible: true });
    await expect(renderOnGeminiWebImage({
      prompt: 'test',
      deadline: Date.now() + 60_000,
      connect,
    })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    expect(log.closed).toBe(false);
  });

  it('stops without clicking Agree on upload consent dialog and keeps the tab open', async () => {
    const { log, connect } = fakeGeminiImage({ consent: true });
    await expect(renderOnGeminiWebImage({
      prompt: 'edit',
      files: ['/tmp/ref.png'],
      deadline: Date.now() + 60_000,
      connect,
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_CONSENT_REQUIRED' });
    expect(log.closed).toBe(false);
    expect(geminiWebImageKeepsTab({ code: 'GEMINI_WEB_CONSENT_REQUIRED' })).toBe(true);
  });

  it('keeps the chat session open on refusal so a retry presses Retry instead of opening a new chat', async () => {
    const busyAnswer = { responded: true, imageUrl: null, text: 'I am unable to generate that right now, try again later.', finished: true };
    const { log, connect } = fakeGeminiImage({
      answers: [
        busyAnswer,
        busyAnswer, // read by pressRetry before clicking Retry
        { responded: true, imageUrl: 'https://lh3.googleusercontent.com/retried.png', text: '', finished: true },
      ],
    });
    const session = {};
    await expect(renderOnGeminiWebImage({
      prompt: 'concert loft',
      deadline: Date.now() + 60_000,
      session,
      connect,
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
    expect(log.closed).toBe(false);
    expect(session.page).toBeTruthy();

    const retried = await renderOnGeminiWebImage({
      prompt: 'concert loft',
      deadline: Date.now() + 60_000,
      session,
      connect,
    });
    expect(retried.bytes.equals(PNG_HEADER)).toBe(true);
    expect(log.clicks).toContain('Retry');
    expect(log.tabs).toBe(1);
    await closeGeminiWebImageSession(session);
    expect(log.closed).toBe(true);
  });

  it('extracts decoded PNG bytes from DOM canvas when Gemini uses a blob: URL', async () => {
    const dataUrl = `data:image/png;base64,${PNG_HEADER.toString('base64')}`;
    const { log, connect } = fakeGeminiImage({
      answers: [
        { responded: true, imageUrl: 'blob:https://gemini.google.com/revoked-id', text: '', finished: true },
        dataUrl, // returned by readDecodedImageFromDom
      ],
    });
    const res = await renderOnGeminiWebImage({
      prompt: 'concert loft blob test',
      deadline: Date.now() + 60_000,
      connect,
    });
    expect(res.bytes.equals(PNG_HEADER)).toBe(true);
    expect(log.closed).toBe(true);
  });
});
