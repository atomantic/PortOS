import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../../lib/fileCore.js', async () => ({ ...(await vi.importActual('../../lib/fileCore.js')), sleep: vi.fn(async () => {}) }));

const { closeGeminiWebSession, GEMINI_WEB_TOOLS, renderOnGeminiWeb, waitForMedia } = await import('./geminiWebDriver.js');

// Just enough of a Playwright page to stand in for the Gemini composer. Each test
// scripts what the app shows: the consent dialog, and the chat's answers in order.
function fakeGemini({
  limit = null, consent = false, uploadClickFails = false, retryButton = true, stopButton = false, multiple = true, rejectsFiles = false,
  hiddenChip = false, chipActivates = true, chipPressed = null, chipLabels = null, optionSticks = true, existingPlayer = false,
  url = 'https://gemini.google.com/app', answers = [], video = { status: 200, type: 'video/mp4' },
} = {}) {
  const log = { clicks: [], files: null, typed: '', closed: false, front: 0, uploaderFilters: [], tabs: 0, connects: 0, gotos: 0, marked: 0 };
  let chooserResolve;
  let chooserReject;
  const chooserEvent = new Promise((resolve, reject) => { chooserResolve = resolve; chooserReject = reject; });
  // Playwright only makes this waiter when a render attaches files; a render without them never reads it.
  chooserEvent.catch(() => {});
  let activeChip = null;
  let pendingOption = null;
  const optionLabels = { 'Aspect ratio': 'Aspect ratio, Landscape (16:9)' };
  const matchesChip = (matcher) => {
    const labels = chipLabels ?? (activeChip ? [activeChip] : []);
    return labels.some((label) => (matcher instanceof RegExp ? matcher.test(label) : label.toLowerCase().includes(String(matcher).toLowerCase())));
  };
  const control = (name, { matcher = null, visibleOnly = false, optionButton = null, radioChoice = null } = {}) => ({
    filter: (options) => {
      if (name === 'uploader') log.uploaderFilters.push(options);
      return control(name, { matcher, visibleOnly: visibleOnly || Boolean(options?.visible), optionButton, radioChoice });
    },
    or: () => control(name, { matcher, visibleOnly, optionButton, radioChoice }),
    first: () => control(name, { matcher, visibleOnly, optionButton, radioChoice }),
    waitFor: async () => {
      if (name === 'dialog' && !consent) await new Promise(() => {});
      if (name === 'tool-chip' && !matchesChip(matcher)) throw new Error('Timed out waiting for tool chip');
    },
    count: async () => {
      if (name === 'tool-chip') {
        if (matchesChip(matcher)) return 1;
        return !visibleOnly && hiddenChip ? 1 : 0;
      }
      return 0;
    },
    getAttribute: async (attr) => {
      if (name === 'tool-chip') return attr === 'aria-pressed' ? chipPressed : null;
      if (attr === 'aria-label' && optionButton) return optionLabels[optionButton] ?? null;
      if (attr === 'aria-label') return 'Aspect ratio, Landscape (16:9)';
      if (attr === 'aria-checked' && radioChoice) return optionSticks && optionLabels[pendingOption]?.includes(radioChoice) ? 'true' : 'false';
      return 'false';
    },
    click: async () => {
      log.clicks.push(name);
      if (name === 'Create video' && chipActivates) activeChip = 'Deselect Videos';
      if (name === 'Create music' && chipActivates) activeChip = 'Deselect Music';
      if (optionButton) pendingOption = optionButton;
      if (radioChoice && optionSticks && pendingOption) optionLabels[pendingOption] = `${pendingOption}, ${radioChoice}`;
      if (name === 'uploader' && uploadClickFails) throw new Error('uploader click timed out');
      if (name === 'uploader' && !consent) chooserResolve({ isMultiple: () => multiple, setFiles: async (files) => {
        if (rejectsFiles) throw new Error('File chooser rejected the mixed attachment');
        log.files = files;
      } });
    },
  });
  const retry = { filter: () => retry, first: () => retry, count: async () => (retryButton ? 1 : 0), click: async () => { log.clicks.push('Retry'); } };
  const latestAnswer = {
    count: async () => 1,
    getByRole: (role, { name } = {}) => (role === 'button' && name.test('Retry') ? retry : control(String(name))),
    evaluate: async () => { log.marked += 1; },
  };
  const stop = { filter: () => stop, first: () => stop, count: async () => (stopButton ? 1 : 0), click: async () => { log.clicks.push('Stop'); } };
  const page = {
    goto: async () => { log.gotos += 1; },
    url: () => url,
    isClosed: () => log.closed,
    getByText: () => ({ filter: () => ({ evaluateAll: async () => limit?.(log) ?? null }) }),
    locator: () => ({ last: () => latestAnswer, count: async () => existingPlayer ? 1 : 0 }),
    getByRole: (role, { name } = {}) => {
      if (role === 'button' && name instanceof RegExp && name.test('Stop response')) return stop;
      if (role === 'button' && name instanceof RegExp && name.test('Upload & tools')) return control('Upload & tools');
      if (role === 'dialog') return control('dialog');
      if (role === 'menuitemradio') return control('mode', { radioChoice: String(name) });
      if ((role === 'menuitemcheckbox' || role === 'menuitem') && name instanceof RegExp) {
        if (name.test('Create video')) return control('Create video');
        if (name.test('Create music')) return control('Create music');
        if (name.test('Upload files')) return control('uploader');
      }
      if (role === 'button' && /Deselect/i.test(String(name))) return control('tool-chip', { matcher: name });
      if (role === 'button' && name instanceof RegExp) {
        const optionButton = ['Aspect ratio', 'Length', 'Vocals'].find((label) => name.test(label));
        if (optionButton) return control(String(name), { optionButton });
      }
      return control(String(name));
    },
    waitForEvent: () => chooserEvent,
    keyboard: { insertText: async (text) => { log.typed = text; } },
    evaluate: async () => answers.shift() ?? { responded: false },
    bringToFront: async () => { log.front += 1; },
    close: async () => { log.closed = true; chooserReject(new Error('Target page has been closed')); },
  };
  const context = {
    newPage: async () => { log.tabs += 1; return page; },
    request: { get: async () => ({
      ok: () => video.status === 200, status: () => video.status, headers: () => ({ 'content-type': video.type }), body: async () => Buffer.from('clip-bytes'),
    }) },
  };
  return { log, connect: async () => { log.connects += 1; return { browser: { close: async () => {} }, context }; } };
}

const sends = (log) => log.clicks.filter((name) => name === 'Send message').length;
const CLIP = { responded: true, mediaUrl: 'https://example.test/clip', text: 'Your video is ready!', finished: true };

let outputDir;
let outputPath;
beforeEach(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'portos-gemini-driver-'));
  outputPath = join(outputDir, 'out.mp4');
});
afterEach(() => rm(outputDir, { recursive: true, force: true }));

const render = (fake, extra = {}) => renderOnGeminiWeb({
  prompt: 'she rides past', files: ['/example/frame.png', '/example/sheet.png'], aspectChoice: 'Landscape (16:9)',
  outputPath, deadline: Date.now() + 60_000, connect: fake.connect, ...extra,
});

describe('renderOnGeminiWeb', () => {
  it('recognizes a blocked composer before opening tools or inserting the prompt', async () => {
    const fake = fakeGemini({ limit: () => ({ clock: '11:35 AM', seconds: 500 }) });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_QUOTA_EXHAUSTED', status: 429 });
    expect(fake.log.clicks).toEqual([]);
    expect(fake.log.typed).toBe('');
  });

  it('stops at the upload menu before the disabled item can time out or send', async () => {
    const fake = fakeGemini({ limit: log => log.clicks.at(-1) === 'Upload & tools' && log.clicks.includes('Create video')
      ? { clock: '11:35 AM', seconds: 500 } : null });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_QUOTA_EXHAUSTED', status: 429 });
    expect(fake.log.clicks).not.toContain('uploader');
    expect(fake.log.typed).toBe('');
    expect(sends(fake.log)).toBe(0);
    expect(fake.log.closed).toBe(true);
  });

  it('reports a late quota banner instead of an attachment timeout', async () => {
    const fake = fakeGemini({ uploadClickFails: true, limit: log => log.clicks.includes('uploader')
      ? { clock: '11:35 AM', seconds: 500 } : null });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_QUOTA_EXHAUSTED' });
    expect(sends(fake.log)).toBe(0);
  });

  it('attaches, sends once, waits through the holding answer, and saves the clip', async () => {
    const fake = fakeGemini({ answers: [
      { responded: false },
      { responded: true, mediaUrl: null, text: 'Generating your video. This could take a few minutes.', finished: false },
      CLIP,
    ] });
    const phases = [];
    await render(fake, { onPhase: (phase) => phases.push(phase) });
    expect(fake.log.files).toEqual(['/example/frame.png', '/example/sheet.png']);
    expect(fake.log.typed).toBe('she rides past');
    expect(sends(fake.log)).toBe(1);
    expect(await readFile(outputPath, 'utf8')).toBe('clip-bytes');
    expect(phases.slice(0, 3)).toEqual(['open', 'attach', 'send']);
    expect(phases.at(-1)).toBe('fetch');
    expect(fake.log.closed).toBe(true);
  });

  it('picks the visible Upload files item by name, since its test id lives only on a hidden copy', async () => {
    const fake = fakeGemini({ answers: [CLIP] });
    await render(fake);
    expect(fake.log.uploaderFilters).toEqual([{ visible: true }]);
    expect(fake.log.files).toEqual(['/example/frame.png', '/example/sheet.png']);
    expect(sends(fake.log)).toBe(1);
    expect(fake.log.clicks.indexOf('uploader')).toBeLessThan(fake.log.clicks.indexOf('Send message'));
  });

  it('attaches the source MP4 and references to the same edit without changing its aspect', async () => {
    const fake = fakeGemini({ answers: [CLIP] });
    const files = ['/example/clip.mp4', '/example/object.png', '/example/place.png'];
    await render(fake, { files, sourceClip: true, aspectChoice: null, prompt: 'Fix the rear tire.\nKeep the camera move.' });
    expect(fake.log.files).toEqual(files);
    expect(fake.log.typed).toBe('Fix the rear tire.\nKeep the camera move.');
    expect(fake.log.clicks).not.toContain('mode');
    expect(sends(fake.log)).toBe(1);
  });

  it('never sends when the composer cannot take the edit inputs together', async () => {
    const fake = fakeGemini({ multiple: false });
    await expect(render(fake, { files: ['/example/clip.mp4', '/example/reference.png'], sourceClip: true, aspectChoice: null }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_REFINEMENT_UNAVAILABLE' });
    expect(fake.log.files).toBeNull();
    expect(sends(fake.log)).toBe(0);
  });

  it('does not send the text prompt if the source clip upload is rejected', async () => {
    const fake = fakeGemini({ rejectsFiles: true });
    await expect(render(fake, { files: ['/example/clip.mp4', '/example/reference.png'], sourceClip: true, aspectChoice: null }))
      .rejects.toMatchObject({ code: 'PUBLISH_STEP_FAILED', context: { step: 'attach the source clip and references' } });
    expect(fake.log.typed).toBe('');
    expect(sends(fake.log)).toBe(0);
  });

  it('leaves the mode picker alone and uses the composer default', async () => {
    const fake = fakeGemini({ answers: [CLIP] });
    await render(fake);
    expect(fake.log.clicks).not.toContain('mode');
    expect(fake.log.clicks.filter((name) => /mode picker/.test(name))).toEqual([]);
  });

  it('fails at once when Gemini answers with a still instead of a clip, without sending again', async () => {
    const fake = fakeGemini({ answers: [{ responded: true, mediaUrl: null, text: '', image: true, finished: true }] });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_NO_VIDEO' });
    expect(sends(fake.log)).toBe(1);
  });

  it('recognizes a blocked composer before opening tools or inserting the prompt', async () => {
    const fake = fakeGemini({ limit: () => ({ clock: '11:35 AM', seconds: 500 }) });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_QUOTA_EXHAUSTED', status: 429 });
    expect(fake.log.clicks).toEqual([]);
    expect(fake.log.typed).toBe('');
  });

  it('stops at the upload terms without agreeing, sending or closing the tab', async () => {
    const fake = fakeGemini({ consent: true });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_CONSENT_REQUIRED' });
    expect(fake.log.clicks).not.toContain('Agree');
    expect(sends(fake.log)).toBe(0);
    expect(fake.log.closed).toBe(false);
  });

  it('fails the step, with nothing left unhandled, when the upload click fails', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const fake = fakeGemini({ uploadClickFails: true });
    await expect(render(fake)).rejects.toMatchObject({ code: 'PUBLISH_STEP_FAILED' });
    await new Promise((resolve) => { setImmediate(resolve); });
    process.off('unhandledRejection', unhandled);
    expect(fake.log.closed).toBe(true);
    expect(sends(fake.log)).toBe(0);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('asks for a sign-in when Google redirects to its login page', async () => {
    const fake = fakeGemini({ url: 'https://accounts.google.com/signin' });
    await expect(render(fake)).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    expect(fake.log.closed).toBe(false);
  });

  it("reports Gemini's refusal in its own words and never sends again", async () => {
    const fake = fakeGemini({ answers: [{ responded: true, mediaUrl: null, text: "You've reached your video limit for today.", finished: true }] });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED', message: expect.stringContaining('video limit') });
    expect(sends(fake.log)).toBe(1);
  });

  it('stops on an error that stays on screen while the page still looks busy', async () => {
    const stuck = { responded: true, mediaUrl: null, text: 'Something went wrong. Please try again later.', finished: false };
    const fake = fakeGemini({ answers: [{ ...stuck }, { ...stuck }, { ...stuck }] });
    await expect(render(fake)).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED', message: expect.stringContaining('Something went wrong') });
    expect(sends(fake.log)).toBe(1);
  });

  it('keeps the chat open and includes its URL when the deadline passes in a conversation', async () => {
    const chatUrl = 'https://gemini.google.com/app/abc123def456';
    const fake = fakeGemini({ url: chatUrl });
    await expect(render(fake, { deadline: Date.now() - 1 })).rejects.toMatchObject({
      code: 'GEMINI_WEB_TIMEOUT',
      message: `Gemini did not deliver a video in time. The chat is still open in the PortOS Browser (${chatUrl}), so it may yet finish there.`,
    });
    expect(sends(fake.log)).toBe(1);
    expect(fake.log.closed).toBe(false);
  });

  it('reports when timeout lands on the bare /app composer with no response instead of claiming an open chat', async () => {
    const fake = fakeGemini({ url: 'https://gemini.google.com/app' });
    await expect(render(fake, { tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, deadline: Date.now() - 1 })).rejects.toMatchObject({
      code: 'GEMINI_WEB_TIMEOUT',
      message: 'Gemini did not deliver a track in time. The prompt was sent, but no conversation started (tab is at https://gemini.google.com/app with no response).',
    });
    expect(fake.log.closed).toBe(false);
  });

  it('reports when Gemini began responding on timeout without a conversation URL', async () => {
    const fake = fakeGemini({
      url: 'https://gemini.google.com/app',
      answers: [{ responded: true, mediaUrl: null, text: 'Generating your video…', finished: false }],
    });
    await expect(render(fake, { deadline: Date.now() - 1 })).rejects.toMatchObject({
      code: 'GEMINI_WEB_TIMEOUT',
      message: 'Gemini did not deliver a video in time. Gemini began responding, but no conversation URL was captured (tab is at https://gemini.google.com/app).',
    });
  });

  it('refuses a download that is not a video and reports actual chat state', async () => {
    const chatUrl = 'https://gemini.google.com/app/chat-download-1';
    const fake = fakeGemini({ url: chatUrl, answers: [CLIP], video: { status: 200, type: 'text/html' } });
    await expect(render(fake)).rejects.toMatchObject({
      code: 'GEMINI_WEB_DOWNLOAD_FAILED',
      message: expect.stringContaining(`The chat is still open in the PortOS Browser (${chatUrl}).`),
    });
    expect(fake.log.closed).toBe(false);
  });

  it('refuses a restored player in the fresh composer before spending a render', async () => {
    const fake = fakeGemini({ existingPlayer: true, answers: [CLIP] });
    await expect(render(fake, { tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null }))
      .rejects.toMatchObject({ code: 'GEMINI_WEB_CHAT_NOT_EMPTY' });
    expect(sends(fake.log)).toBe(0);
  });

  it('makes a track with Create music: sets its menus, keeps the cover art, and saves the MP4', async () => {
    const fake = fakeGemini({ answers: [
      { responded: true, mediaUrl: null, text: 'Composing your track…', finished: false },
      { responded: true, mediaUrl: 'https://example.test/track', text: 'Here is your track.', image: true, finished: true },
    ] });
    await render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Dusty soul ballad\n\nLyrics:\nslow light',
      choices: [{ button: 'Length', choice: 'Short' }, { button: 'Vocals', choice: 'Instrumental' }],
    });
    expect(fake.log.clicks).toContain('Create music');
    expect(fake.log.clicks).not.toContain('Create video');
    expect(fake.log.clicks.filter((name) => name === 'mode')).toHaveLength(2);
    expect(fake.log.typed).toBe('Dusty soul ballad\n\nLyrics:\nslow light');
    expect(sends(fake.log)).toBe(1);
    expect(await readFile(outputPath, 'utf8')).toBe('clip-bytes');
  });

  it('ignores a hidden Deselect Music element and still enables Create music', async () => {
    const fake = fakeGemini({
      hiddenChip: true,
      answers: [{ responded: true, mediaUrl: 'https://example.test/track', text: 'Here is your track.', finished: true }],
    });
    await render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
    });
    expect(fake.log.clicks).toContain('Upload & tools');
    expect(fake.log.clicks).toContain('Create music');
    expect(sends(fake.log)).toBe(1);
  });

  it('aborts with GEMINI_WEB_TOOL_NOT_ACTIVE after one retry and never sends when Create music never activates', async () => {
    const fake = fakeGemini({ chipActivates: false });
    await expect(render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
    })).rejects.toMatchObject({
      code: 'GEMINI_WEB_TOOL_NOT_ACTIVE',
      message: 'Create music is not selected in the Gemini composer; nothing was sent.',
    });
    expect(fake.log.clicks.filter((name) => name === 'Create music')).toHaveLength(2);
    expect(sends(fake.log)).toBe(0);
  });

  it('rejects a visible chip with aria-pressed="false" and never sends', async () => {
    const fake = fakeGemini({ chipPressed: 'false' });
    await expect(render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_TOOL_NOT_ACTIVE' });
    expect(sends(fake.log)).toBe(0);
  });

  it('does not treat a substring button name as the active Deselect Music chip', async () => {
    const fake = fakeGemini({ chipActivates: false, chipLabels: ['Help: Deselect Music'] });
    await expect(render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
    })).rejects.toMatchObject({ code: 'GEMINI_WEB_TOOL_NOT_ACTIVE' });
    expect(sends(fake.log)).toBe(0);
  });

  it('fails before sending when a Length or Vocals selection does not stick', async () => {
    const fake = fakeGemini({ optionSticks: false });
    await expect(render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
      choices: [{ button: 'Length', choice: 'Short' }, { button: 'Vocals', choice: 'Instrumental' }],
    })).rejects.toMatchObject({
      code: 'GEMINI_WEB_OPTION_NOT_SET',
      message: expect.stringContaining('Length: Short'),
    });
    expect(sends(fake.log)).toBe(0);
  });

  it('fails a music render promptly with GEMINI_WEB_NO_TRACK when Gemini finishes with text and no track', async () => {
    const fake = fakeGemini({
      answers: [{ responded: true, mediaUrl: null, text: 'Here is a Python script for your song.', finished: true }],
    });
    await expect(render(fake, {
      tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, prompt: 'Midnight jazz',
    })).rejects.toMatchObject({
      code: 'GEMINI_WEB_NO_TRACK',
      message: 'Gemini finished without returning a track: "Here is a Python script for your song.".',
    });
    expect(sends(fake.log)).toBe(1);
  });

  describe('resending after a busy answer', () => {
    const BUSY = { responded: true, mediaUrl: null, text: 'I am at full capacity. Please try again later.', finished: true };

    it.each([true, false])('skips the retried player until the replacement arrives (finished=%s)', async (finished) => {
      const fake = fakeGemini({ answers: [
        BUSY, BUSY, { responded: false },
        { ...BUSY, retried: true, finished, mediaUrl: 'https://example.test/previous' },
        { ...CLIP, mediaUrl: 'https://example.test/new' },
      ] });
      const download = vi.fn();
      const options = { session: {}, tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, download };
      await expect(render(fake, options)).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      await render(fake, options);
      expect(sends(fake.log)).toBe(1);
      expect(fake.log.clicks.filter((name) => name === 'Retry')).toHaveLength(1);
      expect(download).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), 'https://example.test/new');
    });

    it('presses Retry in the same chat instead of opening a new one, and waits out the old answer', async () => {
      const fake = fakeGemini({ answers: [
        { ...BUSY },
        { ...BUSY }, // read by Retry before it marks the answer
        { ...BUSY, retried: true }, // the old answer, still on screen
        { responded: true, mediaUrl: null, text: 'Generating your video.', finished: false },
        CLIP,
      ] });
      const session = {};
      await expect(render(fake, { session })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      expect(fake.log.closed).toBe(false);
      const phases = [];
      await render(fake, { session, onPhase: (phase) => phases.push(phase) });
      expect(fake.log.clicks.filter((name) => name === 'Retry')).toHaveLength(1);
      expect(fake.log.marked).toBe(1);
      expect(sends(fake.log)).toBe(1);
      expect(fake.log.tabs).toBe(1);
      expect(fake.log.connects).toBe(1);
      expect(fake.log.gotos).toBe(1);
      expect(phases[0]).toBe('send');
      expect(phases).not.toContain('attach');
      expect(await readFile(outputPath, 'utf8')).toBe('clip-bytes');
      expect(fake.log.closed).toBe(true);
    });

    it('reads a word-for-word repeat as the new answer once the settle window passes', async () => {
      const fake = fakeGemini({ answers: [{ ...BUSY }, { ...BUSY }, { ...BUSY, retried: true }, { ...BUSY, retried: true }] });
      const session = {};
      await expect(render(fake, { session })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      const deadline = Date.now() + 60 * 60_000;
      let now = Date.now();
      // Each read of the clock is 40 s later, so the second poll is past the settle window.
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 40_000));
      try {
        await expect(render(fake, { session, deadline })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      } finally {
        clock.mockRestore();
      }
      expect(fake.log.clicks.filter((name) => name === 'Retry')).toHaveLength(1);
      expect(sends(fake.log)).toBe(1);
      expect(session.page).toBeTruthy();
    });

    it('opens a new chat in the same tab when the busy answer offers no Retry', async () => {
      const fake = fakeGemini({ retryButton: false, answers: [{ ...BUSY }, CLIP] });
      const session = {};
      await expect(render(fake, { session })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      await render(fake, { session });
      expect(fake.log.clicks).not.toContain('Retry');
      expect(sends(fake.log)).toBe(2);
      expect(fake.log.tabs).toBe(1);
      expect(fake.log.gotos).toBe(2);
    });

    it('closes the kept chat when the render gives up', async () => {
      const fake = fakeGemini({ answers: [{ ...BUSY }] });
      const session = {};
      await expect(render(fake, { session })).rejects.toMatchObject({ code: 'GEMINI_WEB_REFUSED' });
      expect(fake.log.closed).toBe(false);
      await closeGeminiWebSession(session);
      expect(fake.log.closed).toBe(true);
      expect(session.page).toBeNull();
    });

    it('leaves the conversation tab open after a successful render when keepTabOnSuccess is set', async () => {
      const fake = fakeGemini({ answers: [CLIP] });
      await render(fake, { keepTabOnSuccess: true });
      expect(fake.log.closed).toBe(false);
    });
  });

  describe('stuck timeout detection and stop-on-stuck', () => {
    it('classifies a deadline hit with an unfinished media-free answer as stuck', async () => {
      const read = vi.fn(async () => ({ responded: true, finished: false, mediaUrl: null, text: 'Creating your music…' }));
      await expect(waitForMedia({}, GEMINI_WEB_TOOLS.music, read, { deadline: Date.now() - 1 }))
        .rejects.toMatchObject({
          code: 'GEMINI_WEB_TIMEOUT',
          context: { stuck: true, responded: true, finished: false, hasMedia: false },
        });
    });

    it('does not classify a deadline hit with no response as stuck', async () => {
      const read = vi.fn(async () => ({ responded: false }));
      await expect(waitForMedia({}, GEMINI_WEB_TOOLS.music, read, { deadline: Date.now() - 1 }))
        .rejects.toMatchObject({
          code: 'GEMINI_WEB_TIMEOUT',
          context: { stuck: false, responded: false, finished: false, hasMedia: false },
        });
    });

    it('presses Stop generation and closes the stuck tab when stopOnStuck is enabled', async () => {
      const fake = fakeGemini({
        stopButton: true,
        answers: [{ responded: true, finished: false, mediaUrl: null, text: 'Working…' }],
      });
      await expect(render(fake, {
        tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, deadline: Date.now() - 1, stopOnStuck: true,
      })).rejects.toMatchObject({
        code: 'GEMINI_WEB_TIMEOUT',
        context: { stuck: true, stopped: true },
      });
      expect(fake.log.clicks).toContain('Stop');
      expect(fake.log.closed).toBe(true);
    });

    it('records stopped: false and still closes the stuck tab when Stop is absent', async () => {
      const fake = fakeGemini({
        stopButton: false,
        answers: [{ responded: true, finished: false, mediaUrl: null, text: 'Working…' }],
      });
      await expect(render(fake, {
        tool: GEMINI_WEB_TOOLS.music, files: [], aspectChoice: null, deadline: Date.now() - 1, stopOnStuck: true,
      })).rejects.toMatchObject({
        code: 'GEMINI_WEB_TIMEOUT',
        context: { stuck: true, stopped: false },
      });
      expect(fake.log.clicks).not.toContain('Stop');
      expect(fake.log.closed).toBe(true);
    });
  });
});
