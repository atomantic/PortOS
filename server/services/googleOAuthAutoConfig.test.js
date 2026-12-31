import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock('./messagePlaywrightSync.js', () => ({ getPages: vi.fn(), evaluateOnPage: vi.fn(), findOrOpenPage: vi.fn() }));
vi.mock('./browserService.js', () => ({ navigateToUrl: vi.fn() }));
vi.mock('./googleAuth.js', () => ({
  saveCredentials: vi.fn(),
  getAuthUrl: vi.fn(),
  OAUTH_REDIRECT_URI: 'https://portos.example.test/oauth/callback',
}));
import { evaluateOnPage, getPages } from './messagePlaywrightSync.js';
import { navigateToUrl } from './browserService.js';
import { saveCredentials, getAuthUrl, OAUTH_REDIRECT_URI } from './googleAuth.js';
import { runSteps, runAutomatedSetup } from "./googleOAuthAutoConfig.js";

describe("runSteps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs named steps in order and logs their progress", async () => {
    const calls = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await runSteps([
      { name: "first", run: async () => calls.push("first") },
      { name: "second", run: async () => calls.push("second") },
    ]);

    expect(calls).toEqual(["first", "second"]);
    expect(log).toHaveBeenNthCalledWith(
      1,
      "📅 Auto-config step started: first",
    );
    expect(log).toHaveBeenNthCalledWith(
      2,
      "📅 Auto-config step completed: first",
    );
    expect(log).toHaveBeenNthCalledWith(
      3,
      "📅 Auto-config step started: second",
    );
    expect(log).toHaveBeenNthCalledWith(
      4,
      "📅 Auto-config step completed: second",
    );
  });

  it("fails fast without running later steps", async () => {
    const failure = new Error("step failed");
    const laterStep = vi.fn();
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      runSteps([
        {
          name: "failure",
          run: async () => {
            throw failure;
          },
        },
        { name: "later", run: laterStep },
      ]),
    ).rejects.toThrow(failure);

    expect(laterStep).not.toHaveBeenCalled();
  });
});

// Stop at mocked navigation after the first real progress emit: no Google account or changes.
describe('automated setup progress wire contract', () => {
  it('echoes correlation without account or project details and keeps legacy frames compatible', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    getPages.mockResolvedValue([{ url: 'https://console.cloud.google.com/?project=synthetic-project' }]);
    navigateToUrl.mockRejectedValue(new Error('Synthetic navigation stop'));
    for (const requestId of ['invented-run-1', undefined]) {
      const io = recordingOperatorIo();
      await expect(runAutomatedSetup('example@example.com', io, requestId)).rejects.toThrow('Synthetic navigation stop');
      expect(io.emit).toHaveBeenCalledExactlyOnceWith('calendar:google:autoconfig', {
        step: 'enable-api', message: 'Enabling Google Calendar API...', ...(requestId ? { requestId } : {}),
      });
    }
  });
});

// Drives the whole setup against a fake console: only the tab PortOS opens answers scripts.
describe('automated setup pins CDP tab selection to the opened console tab', () => {
  const CLIENT_ID = '000000000000-synthetic.apps.googleusercontent.com';
  const CLIENT_SECRET = 'synthetic-client-secret';
  const SPOOF_TAB = { id: 'tab-spoof', type: 'page', url: 'https://console.cloud.google.com.example.com/?project=evil' };
  const GENUINE_TAB = { id: 'tab-genuine', type: 'page', url: 'https://console.cloud.google.com/?project=proj%20one%23x#section' };

  let tabs;
  let openedTab;
  let evaluated;

  function answer(script) {
    if (script.includes("document.readyState === 'complete'")) return true;
    if (script.includes("API enabled")) return false;
    if (script.includes("not configured yet")) return false;
    if (script.includes('const patterns')) return 'clicked';
    if (script.includes('const text = dialog.innerText')) return { clientId: CLIENT_ID, clientSecret: null };
    if (script.includes("'/auth/clients/'")) return true;
    if (script.includes('const allText')) return { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
    return undefined;
  }

  // Fake timers: advance the sleeps so the flow runs to completion without real waits.
  async function runSetup() {
    const run = runAutomatedSetup('', recordingOperatorIo());
    run.catch(() => {});
    await vi.runAllTimersAsync();
    return run;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    tabs = [];
    openedTab = null;
    evaluated = [];
    getPages.mockImplementation(async () => (openedTab ? [...tabs, openedTab] : tabs));
    navigateToUrl.mockImplementation(async (url) => {
      openedTab = { id: 'tab-opened', type: 'page', url };
      return { id: 'tab-opened', title: '(loading)', url, type: 'page' };
    });
    evaluateOnPage.mockImplementation(async (page, script) => {
      evaluated.push({ id: page.id, script });
      return answer(script);
    });
    saveCredentials.mockResolvedValue(undefined);
    getAuthUrl.mockResolvedValue({ url: 'https://accounts.example.com/auth' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['lookalike host', 'https://console.cloud.google.com.example.com/?project=x'],
    ['path/query spoof', 'https://example.com/?ref=console.cloud.google.com'],
    ['http scheme', 'http://console.cloud.google.com/?project=x'],
    ['non-default port', 'https://console.cloud.google.com:8443/?project=x'],
  ])('refuses a %s tab', async (_label, url) => {
    tabs = [{ id: 'tab-spoof', type: 'page', url }];
    await expect(runSetup()).rejects.toThrow('Google Cloud Console not open');
    expect(evaluateOnPage).not.toHaveBeenCalled();
    expect(saveCredentials).not.toHaveBeenCalled();
  });

  it('runs the authorized flow only on the opened tab, ignoring a spoof and an earlier genuine tab', async () => {
    tabs = [SPOOF_TAB, GENUINE_TAB];
    const result = await runSetup();

    expect(result).toEqual({ status: 'success', clientId: CLIENT_ID, authUrl: 'https://accounts.example.com/auth' });
    expect(evaluated.length).toBeGreaterThan(0);
    expect(new Set(evaluated.map(e => e.id))).toEqual(new Set(['tab-opened']));
    expect(saveCredentials).toHaveBeenCalledExactlyOnceWith({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  });

  it('never scripts an opened tab that left the console, and captures from a genuine console tab instead', async () => {
    tabs = [GENUINE_TAB];
    navigateToUrl.mockImplementation(async (url) => {
      openedTab = { ...SPOOF_TAB, id: 'tab-opened' };
      return { id: 'tab-opened', title: '(loading)', url, type: 'page' };
    });
    await runSetup();

    expect(new Set(evaluated.map(e => e.id))).toEqual(new Set(['tab-genuine']));
    expect(evaluated.some(e => e.script.includes(JSON.stringify(OAUTH_REDIRECT_URI)))).toBe(false);
    expect(saveCredentials).toHaveBeenCalledExactlyOnceWith({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  });

  it('URL-encodes the project, drops the fragment and serializes the redirect URI', async () => {
    tabs = [GENUINE_TAB];
    await runSetup();

    const urls = navigateToUrl.mock.calls.map(([url]) => url);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url).toContain('?project=proj%20one%23x');
      expect(url).not.toContain('#');
      expect(url).not.toContain('section');
    }

    const scripts = evaluated.map(e => e.script);
    expect(scripts.some(s => s.includes(`setter.call(empty, ${JSON.stringify(OAUTH_REDIRECT_URI)})`))).toBe(true);
    expect(scripts.some(s => s.includes(`'${OAUTH_REDIRECT_URI}'`))).toBe(false);
  });
});
