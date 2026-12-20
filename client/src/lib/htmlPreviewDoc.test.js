// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { PLAYER_BRIDGE_SOURCE, previewDocument } from './htmlPreviewDoc.js';

const policy = (doc) => /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(doc)?.[1] ?? '';

describe('previewDocument', () => {
  it('puts the policy first inside <head> and keeps the doctype and the page untouched', () => {
    const page = '<!doctype html><html lang="en"><head><title>x</title></head><body><script>run()</script></body></html>';
    const out = previewDocument(page);
    expect(out.startsWith('<!doctype html>')).toBe(true);
    expect(out.indexOf('Content-Security-Policy')).toBeLessThan(out.indexOf('<title>'));
    expect(out.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')).toBe(page);
  });

  it('adds a standards-mode head and preserves the page or fragment', () => {
    expect(previewDocument('<html><body>hi</body></html>')).toMatch(/^<!doctype html><head><meta [^>]*><\/head><html><body>hi<\/body><\/html>$/);
    expect(previewDocument('<div>hi</div>')).toMatch(/^<!doctype html><head><meta [^>]*><\/head><div>hi<\/div>$/);
  });

  it.each([
    '<!-- <head> --><p>Preview</p>',
    '<html data-example="<head>"><body>Preview</body></html>',
    `<script>const label = '<head>';</script><p>Preview</p>`,
    '<img src="preview.png"><head></head><p>Preview</p>',
  ])('places the policy in a complete head before %s', (page) => {
    const output = previewDocument(`<!DOCTYPE html>${page}`);
    expect(output).toMatch(/^<!DOCTYPE html><head><meta http-equiv="Content-Security-Policy" content="[^"]+"><\/head>/);
    expect(output.slice(output.indexOf('</head>') + '</head>'.length)).toBe(page);
  });

  it('refuses network access while still allowing inline script and style', () => {
    const csp = policy(previewDocument('<html><head></head></html>'));
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    for (const directive of ['base-uri', 'object-src', 'frame-src', 'worker-src', 'form-action']) {
      expect(csp.split('; ')).toContain(`${directive} 'none'`);
    }
    expect(csp).not.toMatch(/connect-src|https?:/);
  });

  it('adds the player bridge after the policy only when asked, leaving the page untouched', () => {
    const page = '<!doctype html><html><head><title>x</title></head><body><button>Play</button></body></html>';
    expect(previewDocument(page)).not.toContain(PLAYER_BRIDGE_SOURCE);
    const out = previewDocument(page, { player: true });
    expect(out.indexOf('Content-Security-Policy')).toBeLessThan(out.indexOf(PLAYER_BRIDGE_SOURCE));
    expect(out.indexOf(PLAYER_BRIDGE_SOURCE)).toBeLessThan(out.indexOf('<title>'));
    expect(out.replace(/<meta http-equiv="Content-Security-Policy"[^>]*><script>[\s\S]*?<\/script>/, '')).toBe(page);
  });
  it.each([
    ['Plant a Seed', 'interactive'],
    ['Display options', 'interactive'],
    ['Start a game', 'interactive'],
    ['Play', 'page'],
    ['Play with sound', 'page'],
  ])('identifies a visible %s button as %s before showing any transport', (label, expected) => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(previewDocument('<p></p>', { player: true }))[1];
    const sent = [];
    const listeners = {};
    const button = {
      textContent: label,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 40, height: 20 }),
    };
    function Media() {}
    Media.prototype.play = function play() {};
    new Function('window', 'HTMLMediaElement', 'addEventListener', 'parent', 'document', script)(
      {}, Media, (type, fn) => { listeners[type] = fn; },
      { postMessage: (data) => sent.push(data.type) }, { querySelectorAll: () => [button] },
    );
    listeners.load();
    expect(sent).toEqual([expected]);
  });

  it('reports started only when playback actually begins, not when a start is refused', async () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(previewDocument('<p></p>', { player: true }))[1];
    const sent = [];
    const listeners = {};
    const parent = { postMessage: (d) => sent.push(d.type) };
    function Offline() {}
    function Source() {}
    Source.prototype.start = function start() { return 'started-original'; };
    function Media() {}
    Media.prototype.play = function play() { return this.result; };
    const button = { getAttribute: () => 'Play', textContent: 'Play', closest: () => button };
    const context = (state) => {
      const handlers = [];
      return { state, addEventListener: (_, fn) => handlers.push(fn), removeEventListener: () => {}, run() { this.state = 'running'; handlers.forEach((fn) => fn()); } };
    };
    new Function('window', 'HTMLMediaElement', 'OfflineAudioContext', 'addEventListener', 'parent', 'document', script)(
      { AudioScheduledSourceNode: Source, OfflineAudioContext: Offline }, Media, Offline,
      (type, fn) => { listeners[type] = fn; }, parent, {},
    );
    const press = () => listeners.click({ target: button });
    const settle = () => new Promise((r) => setTimeout(r, 0));

    press();
    const refused = Object.assign(new Media(), { result: Promise.reject(new Error('NotAllowedError')) });
    const kept = refused.play();
    await expect(kept).rejects.toThrow('NotAllowedError');
    await settle();
    expect(sent).toEqual(['pressed']);

    const offline = Object.assign(new Source(), { context: Object.assign(new Offline(), { state: 'running' }) });
    expect(offline.start()).toBe('started-original');
    const suspended = context('suspended');
    Object.assign(new Source(), { context: suspended }).start();
    expect(sent).toEqual(['pressed']);
    suspended.run();
    expect(sent).toEqual(['pressed', 'started']);

    press();
    Object.assign(new Media(), { result: Promise.resolve() }).play();
    await settle();
    expect(sent).toEqual(['pressed', 'started', 'pressed', 'started']);
  });
  it('drives a film from outside: hides its own controls, hands over its soundtrack and draws from the player clock', async () => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(previewDocument('<p></p>', { player: true }))[1];
    document.body.innerHTML = '<div id="app"><div id="stage"><canvas></canvas></div><div id="bar"><button>Play with sound</button><span>0:00 / 2:30</span></div><p id="hint">Press Play</p></div>';
    const canvas = document.querySelector('canvas');
    canvas.getBoundingClientRect = () => ({ width: 1600, height: 900 });
    const sent = [];
    const listeners = {};
    const frames = [];
    const soundtrack = new Uint8Array([1, 2, 3, 4]);
    const film = { renderAt: (t) => frames.push(t), renderAudio: async () => soundtrack };
    const parent = { postMessage: (d, _origin, transfer) => sent.push({ ...d, transfer }) };
    function Media() {}
    Media.prototype.play = function play() {};
    new Function('window', 'HTMLMediaElement', 'addEventListener', 'dispatchEvent', 'parent', 'requestAnimationFrame', 'cancelAnimationFrame', script)(
      film, Media, (type, fn) => { listeners[type] = fn; }, () => {}, parent, () => 1, () => {},
    );
    listeners.load();
    expect(sent.map((m) => m.type)).toEqual(['film']);
    expect(document.getElementById('bar').style.display).toBe('none');
    expect(document.getElementById('hint').style.display).toBe('none');
    expect(document.getElementById('stage').style.display).toBe('');
    expect(canvas.style.position).toBe('fixed');

    const fromParent = (data) => listeners.message({ source: parent, data: { source: PLAYER_BRIDGE_SOURCE, ...data } });
    listeners.message({ source: {}, data: { source: PLAYER_BRIDGE_SOURCE, type: 'audio' } });
    fromParent({ type: 'audio' });
    await new Promise((r) => setTimeout(r, 0));
    const handed = sent.find((m) => m.type === 'audio');
    expect(sent.filter((m) => m.type === 'audio')).toHaveLength(1);
    expect([...new Uint8Array(handed.data)]).toEqual([1, 2, 3, 4]);
    expect(handed.transfer).toEqual([handed.data]);

    fromParent({ type: 'seek', t: 12.5, playing: false });
    expect(frames).toEqual([12.5]);
  });
});
