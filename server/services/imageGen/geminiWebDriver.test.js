import { writeFile } from 'node:fs/promises';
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
  islandUi = false,
  aspectOptionAvailable = false,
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

  let downloadResolve;
  let downloadReject;
  const downloadEvent = new Promise((resolve, reject) => {
    downloadResolve = resolve;
    downloadReject = reject;
  });
  downloadEvent.catch(() => {});

  let chipActive = false;
  const toolsButtonLabel = islandUi ? 'Open input menu to select tools and upload types' : 'Upload & tools';
  const createImageLabel = islandUi ? 'image_create\nCreate images' : 'Create image';
  const uploadFilesLabel = islandUi ? 'attach_file\nUpload files' : 'Upload files';
  const chipLabel = islandUi ? 'Deselect Create images' : 'Deselect Image';
  const downloadLabel = islandUi ? 'Download full size' : 'Download full size image';
  const aspectButtonLabel = islandUi ? 'aspect_ratio\nAspect ratio\nkeyboard_arrow_down' : 'Aspect ratio';
  const matches = (matcher, label) => (matcher instanceof RegExp ? matcher.test(label) : matcher === label);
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
      if (name === 'tool-chip') return chipActive ? 1 : 0;
      if (name === 'aspect-button') return aspectOptionAvailable && (!islandUi || log.typed.length > 0) ? 1 : 0;
      if (name === 'aspect-option') return aspectOptionAvailable ? 1 : 0;
      return 0;
    },
    isDisabled: async () => name === 'create-image' && toolDisabled,
    getAttribute: async (attr) => {
      if (attr === 'aria-disabled' && name === 'create-image') return toolDisabled ? 'true' : 'false';
      if (name === 'tool-chip') return null;
      if (name === 'aspect-button') return null;
      return 'false';
    },
    innerText: async () => (name === 'aspect-button' ? aspectButtonLabel : ''),
    click: async () => {
      log.clicks.push(name);
      if (name === 'create-image') chipActive = true;
      if (name === 'full-size') {
        downloadResolve({
          saveAs: async (target) => { await writeFile(target, PNG_HEADER); },
          delete: async () => { log.downloadDeleted = true; },
        });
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
    getByRole: (role, { name } = {}) => {
      if (role === 'button' && matches(name, islandUi ? 'Redo' : 'Retry')) return retry;
      if (role === 'button' && matches(name, downloadLabel)) return makeControl('full-size');
      return makeControl(String(name));
    },
    evaluate: async () => {},
  };

  const page = {
    goto: async () => { log.gotos += 1; },
    url: () => url,
    isClosed: () => log.closed,
    getByText: () => ({ filter: () => ({ evaluateAll: async () => null }) }),
    locator: () => ({ last: () => latestAnswer }),
    getByRole: (role, { name } = {}) => {
      if (role === 'dialog') return makeControl('dialog');
      if (role === 'link' && matches(name, 'Sign in')) return makeControl('signin');
      if (role === 'textbox' && matches(name, islandUi ? (chipActive ? 'Describe your image' : 'Ask Gemini') : 'Enter a prompt')) {
        return makeControl('composer');
      }
      if (role === 'button' && matches(name, toolsButtonLabel)) return makeControl(toolsButtonLabel);
      if (role === 'button' && matches(name, chipLabel)) return makeControl('tool-chip');
      if (role === 'button' && matches(name, aspectButtonLabel)) return makeControl('aspect-button');
      if (role === 'menuitemradio') return makeControl('aspect-option');
      if ((role === 'menuitemcheckbox' || role === 'menuitem') && matches(name, createImageLabel)) return makeControl('create-image');
      if (role === 'menuitem' && matches(name, uploadFilesLabel)) return makeControl('uploader');
      return makeControl(String(name));
    },
    waitForEvent: (eventName) => (eventName === 'download' ? downloadEvent : chooserEvent),
    keyboard: {
      insertText: async (text) => { log.typed = text; },
      press: async () => {},
    },
    evaluate: async () => answers.shift() ?? { responded: false },
    bringToFront: async () => { log.front += 1; },
    close: async () => {
      log.closed = true;
      chooserReject(new Error('Target page has been closed'));
      downloadReject(new Error('Target page has been closed'));
    },
  };

  const downloads = Array.isArray(download) ? [...download] : [download];
  const context = {
    newPage: async () => { log.tabs += 1; return page; },
    request: {
      get: async (fetchUrl, options) => {
        log.fetches.push({ url: fetchUrl, options });
        const next = downloads.length > 1 ? downloads.shift() : downloads[0];
        return {
          ok: () => next.status === 200,
          status: () => next.status,
          headers: () => ({ 'content-type': next.type ?? '', ...(next.location ? { location: next.location } : {}) }),
          body: async () => next.bytes ?? Buffer.alloc(0),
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
        { responded: true, mediaUrl: 'https://lh3.googleusercontent.com/img.png', text: '', finished: true },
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

  it('downloads the full-size file from the Gemini tab via page download event', async () => {
    const { log, connect } = fakeGeminiImage({
      fullSize: true,
      answers: [{ responded: true, mediaUrl: 'https://lh3.googleusercontent.com/preview.png', text: '', finished: true }],
    });
    const { bytes } = await renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    });
    expect(bytes).toEqual(PNG_HEADER);
    expect(log.fetches).toEqual([]);
    expect(log.downloadDeleted).toBe(true);
  });

  it('follows redirects across allowlisted Google image hosts (lh3.google.com -> lh3.googleusercontent.com)', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      answers: [{ responded: true, mediaUrl: 'https://lh3.google.com/gg/example-image', text: '', finished: true }],
      download: [
        { status: 302, type: 'text/html', location: 'https://lh3.googleusercontent.com/rd-gg/example-image' },
        { status: 200, type: 'image/png', bytes: PNG_HEADER },
      ],
    });
    const { bytes } = await renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    });
    expect(bytes).toEqual(PNG_HEADER);
    expect(log.fetches.map((f) => f.url)).toEqual([
      'https://lh3.google.com/gg/example-image',
      'https://lh3.googleusercontent.com/rd-gg/example-image',
    ]);
    expect(log.fetches.every((f) => f.options.maxRedirects === 0)).toBe(true);
  });

  it('rejects a redirect from an allowlisted host to an untrusted host', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      answers: [{ responded: true, mediaUrl: 'https://lh3.google.com/gg/example-image', text: '', finished: true }],
      download: [
        { status: 302, type: 'text/html', location: 'https://example.test/evil.png' },
      ],
    });
    await expect(renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_DOWNLOAD_FAILED' });
    expect(log.fetches).toHaveLength(1);
    expect(log.closed).toBe(false);
  });

  it('rejects redirect loops exceeding the redirect hop limit', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      answers: [{ responded: true, mediaUrl: 'https://lh3.google.com/gg/loop', text: '', finished: true }],
      download: { status: 302, type: 'text/html', location: 'https://lh3.googleusercontent.com/rd-gg/loop' },
    });
    await expect(renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    })).rejects.toMatchObject({
      code: 'GEMINI_WEB_DOWNLOAD_FAILED',
      message: expect.stringContaining('exceeded redirect limit'),
    });
    expect(log.fetches).toHaveLength(4);
    expect(log.closed).toBe(false);
  });

  it('does not fetch an image source outside the Gemini download hosts', async () => {
    const { log, connect } = fakeGeminiImage({
      answers: [{ responded: true, mediaUrl: 'https://example.test/generated.png', text: '', finished: true }],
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
    const busyAnswer = { responded: true, mediaUrl: null, text: 'I am unable to generate that right now, try again later.', finished: true };
    const { log, connect } = fakeGeminiImage({
      answers: [
        busyAnswer,
        busyAnswer, // read by pressRetry before clicking Retry
        { responded: true, mediaUrl: 'https://lh3.googleusercontent.com/retried.png', text: '', finished: true },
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
        { responded: true, mediaUrl: 'blob:https://gemini.google.com/revoked-id', text: '', finished: true },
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

  // The image lane's wait rules, now served by the shared driver's loop (#21622).
  it.each([
    ['a finished answer without a picture', { responded: true, mediaUrl: null, text: 'Here is a  description\nof the scene.', finished: true },
      { code: 'GEMINI_WEB_NO_IMAGE', message: 'Gemini finished without returning an image: "Here is a description of the scene.".' }],
    ['a policy refusal', { responded: true, mediaUrl: null, text: 'That request goes against my policy.', finished: true },
      { code: 'GEMINI_WEB_REFUSED', message: 'Gemini did not render this image: That request goes against my policy.' }],
  ])('fails on %s', async (_label, answer, expected) => {
    const { log, connect } = fakeGeminiImage({ answers: [answer] });
    await expect(renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect })).rejects.toMatchObject(expected);
    expect(log.fetches).toEqual([]);
  });

  it('gives an unfinished answer a poll to swap in its full-size picture', async () => {
    const { log, connect } = fakeGeminiImage({
      answers: [
        { responded: true, mediaUrl: 'https://lh3.googleusercontent.com/preview.png', text: '', finished: false },
        { responded: true, mediaUrl: 'https://lh3.googleusercontent.com/full.png', text: '', finished: false },
      ],
    });
    await renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect });
    expect(log.fetches.map((fetch) => fetch.url)).toEqual(['https://lh3.googleusercontent.com/full.png']);
  });

  it('times out naming an image and includes the conversation URL when open', async () => {
    const chatUrl = 'https://gemini.google.com/app/img-chat-42';
    const { connect } = fakeGeminiImage({ url: chatUrl, answers: [{ responded: true, mediaUrl: null, text: 'Working on it', finished: false }] });
    await expect(renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() - 1, connect })).rejects.toMatchObject({
      code: 'GEMINI_WEB_TIMEOUT',
      message: `Gemini did not deliver an image in time. The chat is still open in the PortOS Browser (${chatUrl}), so it may yet finish there.`,
    });
  });

  it('does not claim an open chat on image download failure when tab is on /app', async () => {
    const { log, connect } = fakeGeminiImage({
      url: 'https://gemini.google.com/app',
      answers: [{ responded: true, mediaUrl: 'https://example.test/generated.png', text: '', finished: true }],
    });
    await expect(renderOnGeminiWebImage({
      prompt: 'test', deadline: Date.now() + 60_000, connect,
    })).rejects.toMatchObject({
      code: 'GEMINI_WEB_DOWNLOAD_FAILED',
      message: 'Gemini returned an unexpected image source. No conversation URL was captured (tab is at https://gemini.google.com/app).',
    });
    expect(log.fetches).toEqual([]);
  });

  it('supports the React island composer, aspect ratio after prompt entry, and Download full size button', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      aspectOptionAvailable: true,
      fullSize: true,
      url: 'https://gemini.google.com/app/island-1',
      answers: [
        { responded: true, mediaUrl: 'https://lh3.google.com/gg-dl/example-image', text: '', finished: true },
      ],
    });
    const res = await renderOnGeminiWebImage({
      prompt: 'painterly underground concert hall',
      aspectChoice: '16:9',
      files: ['/tmp/ref.png'],
      deadline: Date.now() + 60_000,
      connect,
    });
    expect(res.bytes.equals(PNG_HEADER)).toBe(true);
    expect(log.clicks).toContain('Open input menu to select tools and upload types');
    expect(log.clicks).toContain('create-image');
    expect(log.clicks).toContain('aspect-button');
    expect(log.clicks).toContain('aspect-option');
    expect(log.clicks.indexOf('composer')).toBeLessThan(log.clicks.indexOf('aspect-button'));
    expect(log.clicks).toContain('full-size');
    expect(log.files).toEqual(['/tmp/ref.png']);
    expect(log.closed).toBe(true);
  });

  it('allows direct image fallback from lh3.google.com while rejecting arbitrary google.com subdomains', async () => {
    const allowed = fakeGeminiImage({
      islandUi: true,
      answers: [{ responded: true, mediaUrl: 'https://lh3.google.com/gg-dl/full-res', text: '', finished: true }],
    });
    const ok = await renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect: allowed.connect });
    expect(ok.bytes.equals(PNG_HEADER)).toBe(true);
    expect(allowed.log.fetches.map((f) => f.url)).toEqual(['https://lh3.google.com/gg-dl/full-res']);

    const blocked = fakeGeminiImage({
      islandUi: true,
      answers: [{ responded: true, mediaUrl: 'https://mail.google.com/secret.png', text: '', finished: true }],
    });
    await expect(renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect: blocked.connect }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_DOWNLOAD_FAILED' });
    expect(blocked.log.fetches).toEqual([]);
  });

  it('classifies the React island error reply as a retryable refusal', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      answers: [{
        responded: true,
        mediaUrl: null,
        text: 'I seem to be encountering an error. Can I try something else for you?',
        finished: true,
      }],
    });
    await expect(renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
    expect(log.fetches).toEqual([]);
  });

  it('waits briefly for a finished island image to finish decoding when Download full size is already mounted', async () => {
    const { log, connect } = fakeGeminiImage({
      islandUi: true,
      answers: [
        { responded: true, mediaUrl: null, hasDownloadBtn: true, text: 'Edit download thumb_up', finished: true },
        { responded: true, mediaUrl: 'https://lh3.google.com/gg-dl/decoded', hasDownloadBtn: true, text: 'Edit download thumb_up', finished: true },
      ],
    });
    const res = await renderOnGeminiWebImage({ prompt: 'test', deadline: Date.now() + 60_000, connect });
    expect(res.bytes.equals(PNG_HEADER)).toBe(true);
    expect(log.fetches.map((f) => f.url)).toEqual(['https://lh3.google.com/gg-dl/decoded']);
  });
});
