import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { creditsOutroPrefill, creditsOutroSeconds, drawCreditsOutro, normalizeCreditsOutro } from './musicVideoCreditsOutro.js';
import { endingParts, endingPartAt, endingSeconds } from './musicVideoEnding.js';
import { musicVideoProjectUpdateSchema } from './routeValidation/project.js';

describe('credits ending', () => {
  it('keeps every line as typed, drops empty ones and clamps its length', () => {
    expect(normalizeCreditsOutro(null)).toBeNull();
    const credits = normalizeCreditsOutro({
      enabled: true, durationSec: 99, title: '  Example   Song ', lines: [{ role: 'Directed by', name: 'Alice' }, { role: ' ', name: '' }, { name: 'Bob' }],
    });
    expect(credits).toMatchObject({ enabled: true, durationSec: 30, title: 'Example Song', lines: [{ role: 'Directed by', name: 'Alice' }, { role: '', name: 'Bob' }] });
    // On with nothing to show adds no time.
    expect(creditsOutroSeconds({ enabled: true })).toBe(0);
    expect(creditsOutroSeconds({ ...credits, enabled: false })).toBe(0);
    expect(creditsOutroSeconds(credits)).toBe(30);
  });

  it('fills from the track, its artist\'s credit name and album, falling back to the project name', () => {
    const credits = creditsOutroPrefill({
      project: { name: 'Example Song v3' },
      track: { title: 'Example Song', artist: 'Track Text' },
      artist: { name: 'Example Artist', creditName: 'E. Artist' },
      album: { title: 'Example Album' },
      year: 2026,
    });
    expect(credits).toMatchObject({
      enabled: true, title: 'Example Song', artist: 'E. Artist', quoteTitle: false, footer: '© 2026 E. Artist',
      lines: [
        { role: 'Directed by', name: 'E. Artist' }, { role: 'Music by', name: 'E. Artist' },
        { role: 'Produced by', name: 'E. Artist' }, { role: 'From the album', name: 'Example Album' },
      ],
    });
    const bare = creditsOutroPrefill({ project: { name: 'Example Song v2' }, year: 2026 });
    expect(bare).toMatchObject({ title: 'Example Song', artist: '', footer: '' });
  });

  it('uses the saved optional performer, title treatment, and block styling in the inlined final-render page', async () => {
    // Load native source so Vitest's rewritten imports don't leak into toString().
    const { endingPageSource } = createRequire(import.meta.url)('./musicVideoEnding.js');
    const record = {
      enabled: true, layout: 'grid', title: 'Example song', artist: 'Example artist', showPerformer: false, quoteTitle: false,
      titleFont: 'condensed', bodyFont: 'mono', textColor: '#FFDDBB', labelColor: '#AA5577', backgroundColor: '#160C20',
      lines: [{ role: 'Starring', name: 'First Name\r\nSecond Name' }, { role: 'A note', name: 'Third line\nFourth line' }],
      footer: 'Made in the rain',
    };
    const project = musicVideoProjectUpdateSchema.parse({ creditsOutro: record });
    const parts = endingParts(project);
    expect(parts[0].credits.lines[0].name).toBe('First Name\nSecond Name');
    expect(creditsOutroSeconds({ enabled: true, artist: 'Hidden artist', showPerformer: false })).toBe(0);
    expect(musicVideoProjectUpdateSchema.safeParse({ creditsOutro: { titleFont: 'arbitrary', textColor: 'red' } }).success).toBe(false);
    const render = (inputParts, time = 5) => {
      const drawn = [];
      const backgrounds = [];
      const ctx = {
        measureText: (s) => ({ width: s.length * 10 }), save() {}, restore() {}, setTransform() {},
        fillText(text, x, y) { drawn.push({ text, x, y, font: this.font, color: this.fillStyle }); },
        fillRect() { backgrounds.push(this.fillStyle); },
      };
      const env = { document: { getElementById: () => ({ getContext: () => ctx }) }, requestAnimationFrame: (cb) => cb() };
      runInNewContext(endingPageSource({ parts: inputParts, stats: {}, width: 1280, height: 720, fps: 24, durationSec: 10 }), env);
      return env.portosComposition.seek(time).then(() => ({ drawn, backgrounds }));
    };
    const { drawn, backgrounds } = await render(parts);
    expect(drawn.map(({ text }) => text)).toEqual(['Example song', 'STARRING', 'First Name', 'Second Name', 'A NOTE', 'Third line', 'Fourth line', 'Made in the rain']);
    expect(drawn[0]).toMatchObject({ font: expect.stringContaining('MV Credits Condensed'), color: '#ffddbb' });
    expect(drawn[1]).toMatchObject({ font: expect.stringContaining('MV Credits Mono'), color: '#aa5577' });
    expect(drawn[2].x).toBe(drawn[3].x);
    expect(drawn[3].y).toBeGreaterThan(drawn[2].y);
    expect(drawn[5].x).not.toBe(drawn[2].x);
    expect(drawn.at(-1).y).toBeGreaterThan(drawn[6].y);
    expect(backgrounds).toEqual(['#160c20']);
    const held = endingParts(musicVideoProjectUpdateSchema.parse({ creditsOutro: { ...record, fadeOut: false } }));
    const last = 10 - 1 / 24;
    expect((await render(parts, last)).backgrounds.at(-1)).toBe('#000');
    expect(await render(held, last)).toEqual({ drawn, backgrounds });
    expect((await render(held, 0)).backgrounds.at(-1)).toBe('#000');
    const legacy = await render(endingParts({ creditsOutro: { enabled: true, title: 'Old title', artist: 'Old artist' } }));
    expect(legacy.drawn.map(({ text }) => text)).toEqual(['“Old title”', 'PERFORMED BY', 'OLD ARTIST']);
  });

  it('plays after the floor on one clock', () => {
    const project = {
      statsOutro: { enabled: true, durationSec: 8 },
      creditsOutro: { enabled: true, durationSec: 10, title: 'Example Song' },
    };
    const parts = endingParts(project);
    expect(parts.map(({ kind, startSec, durationSec }) => ({ kind, startSec, durationSec })))
      .toEqual([{ kind: 'floor', startSec: 0, durationSec: 8 }, { kind: 'credits', startSec: 8, durationSec: 10 }]);
    expect(endingSeconds(project)).toBe(18);
    expect(endingPartAt(parts, 3)).toMatchObject({ part: { kind: 'floor' }, t: 3 });
    expect(endingPartAt(parts, 9.5)).toMatchObject({ part: { kind: 'credits' }, t: 1.5 });
    expect(endingPartAt(parts, 40)).toMatchObject({ part: { kind: 'credits' }, t: 10 });
    expect(endingSeconds({ statsOutro: null, creditsOutro: null })).toBe(0);
  });

  it('holds a short card still and rolls a long one up the frame', () => {
    const texts = (credits, t) => {
      const drawn = [];
      const ctx = new Proxy({ measureText: (text) => ({ width: text.length * 10 }), fillText: (text, _x, y) => drawn.push({ text, y }) }, {
        get: (target, key) => (key in target ? target[key] : () => {}),
        set: () => true,
      });
      drawCreditsOutro(ctx, { width: 1280, height: 720, t, durationSec: 10, credits: normalizeCreditsOutro(credits) });
      return drawn;
    };
    const short = { enabled: true, title: 'Example Song', artist: 'Example Artist', lines: [{ role: 'Directed by', name: 'Alice' }] };
    expect(texts(short, 3).find((d) => d.text === 'Alice').y).toBe(texts(short, 7).find((d) => d.text === 'Alice').y);
    const long = { ...short, lines: Array.from({ length: 20 }, (_, i) => ({ role: 'Special thanks', name: `Person ${i}` })) };
    const early = texts(long, 3).find((d) => d.text === 'Person 0');
    const later = texts(long, 3.2).find((d) => d.text === 'Person 0');
    expect(later.y).toBeLessThan(early.y);
    // The grid shows every credit on the one frame, still.
    const grid = texts({ ...long, layout: 'grid' }, 5);
    expect(grid.filter((d) => d.text.startsWith('Person '))).toHaveLength(20);
    expect(grid.every((d) => d.y > 0 && d.y < 720)).toBe(true);
    expect(texts({ ...long, layout: 'grid' }, 7)).toEqual(grid);
  });

  it('normalizes and renders styled cards with social handles and optional background still', () => {
    const record = {
      enabled: true, layout: 'grid', style: 'analog-16mm', title: 'Example Song', showPerformer: false,
      accentColor: '#F5B038', backgroundImageId: 'shot-bg.png',
      lines: [{ role: 'Directed by', name: 'Alice' }],
      socials: [{ platform: 'youtube', handle: '@example_yt' }, { platform: 'x', handle: '@example_x' }],
    };
    const parsed = musicVideoProjectUpdateSchema.parse({ creditsOutro: record });
    const normalized = normalizeCreditsOutro(parsed.creditsOutro);
    expect(normalized).toMatchObject({
      style: 'analog-16mm',
      backgroundImageId: 'shot-bg.png',
      socials: [{ platform: 'youtube', handle: '@example_yt' }, { platform: 'x', handle: '@example_x' }],
    });
    expect(creditsOutroSeconds({ enabled: true, socials: [{ platform: 'x', handle: '@solo' }] })).toBe(10);

    const drawn = [];
    const ctx = new Proxy({
      measureText: (text) => ({ width: text.length * 10 }),
      fillText: (text, x, y) => drawn.push({ text, x, y }),
      createRadialGradient: () => ({ addColorStop() {} }),
    }, {
      get: (target, key) => (key in target ? target[key] : () => {}),
      set: () => true,
    });
    for (const style of ['analog-16mm', 'mtv-broadcast', 'snapshot-print', 'festival-poster']) {
      drawn.length = 0;
      drawCreditsOutro(ctx, { width: 1280, height: 720, t: 5, durationSec: 10, credits: { ...normalized, style } });
      expect(drawn.some((d) => d.text === '@example_yt'), style).toBe(true);
      expect(drawn.some((d) => d.text === '@example_x'), style).toBe(true);
    }
  });

  describe('frame bounds', () => {
    // A recording 2D context whose text width follows the font size, so a shrunk layout measures smaller.
    const recorder = () => {
      const texts = [];
      const points = [];
      const stack = [];
      let offset = { x: 0, y: 0 };
      const state = {
        font: '10px sans-serif', textAlign: 'left',
        measureText: (text) => ({ width: text.length * parseFloat(/(\d+(?:\.\d+)?)px/.exec(state.font)[1]) * 0.6 }),
        fillText: (text, x, y) => {
          const w = state.measureText(text).width;
          const left = state.textAlign === 'center' ? x - w / 2 : state.textAlign === 'right' ? x - w : x;
          texts.push({ text, left, right: left + w, y });
        },
        save: () => stack.push(offset),
        restore: () => { offset = stack.pop() || offset; },
        translate: (x, y) => { offset = { x: offset.x + x, y: offset.y + y }; },
        moveTo: (x, y) => points.push({ x: x + offset.x, y: y + offset.y }),
        lineTo: (x, y) => points.push({ x: x + offset.x, y: y + offset.y }),
        createRadialGradient: () => ({ addColorStop() {} }),
      };
      const ctx = new Proxy(state, { get: (target, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
      return { ctx, texts, points };
    };
    const credit = (extra) => normalizeCreditsOutro({ enabled: true, layout: 'grid', ...extra });
    const lines = Array.from({ length: 14 }, (_, i) => ({ role: `Role number ${i}`, name: `A fairly long credited name ${i}\nSecond name ${i}` }));

    it('keeps a 14-line mtv-broadcast grid with a long title and handles inside the safe area', () => {
      for (const [width, height] of [[1280, 720], [1080, 1920]]) {
        const { ctx, texts } = recorder();
        const record = credit({
          style: 'mtv-broadcast', title: 'An exceptionally long song title that keeps going and going', artist: 'Example Artist',
          lines, footer: '© 2026 Example Artist and a long footer line',
          socials: [{ platform: 'x', handle: '@example_one' }, { platform: 'web', handle: 'example.com/a/long/path' }],
        });
        drawCreditsOutro(ctx, { width, height, t: 5, durationSec: 10, credits: record });
        const body = texts.filter((d) => d.text !== 'STEREO · FIN');
        expect(body.filter((d) => d.text.startsWith('Second name'))).toHaveLength(14);
        const safeW = width * 0.78;
        const safeH = height * 0.76;
        for (const d of body) {
          expect(d.left, `${d.text} @${width}`).toBeGreaterThanOrEqual((width - safeW) / 2 - 1);
          expect(d.right, `${d.text} @${width}`).toBeLessThanOrEqual((width + safeW) / 2 + 1);
          expect(d.y, `${d.text} @${width}`).toBeGreaterThanOrEqual((height - safeH) / 2 - 1);
          expect(d.y, `${d.text} @${width}`).toBeLessThanOrEqual((height + safeH) / 2 + 1);
        }
      }
    });

    it('wraps six social handles into rows that stay inside the safe width at 9:16', () => {
      const socials = ['youtube', 'x', 'instagram', 'tiktok', 'suno', 'web'].map((platform, i) => ({ platform, handle: `@example_handle_number_${i}_long` }));
      for (const layout of ['grid', 'roll']) {
        for (const style of ['classic', 'mtv-broadcast']) {
          const { ctx, texts, points } = recorder();
          drawCreditsOutro(ctx, { width: 1080, height: 1920, t: 5, durationSec: 10, credits: credit({ layout, style, title: 'Example', socials }) });
          const handles = texts.filter((d) => d.text.startsWith('@example_handle'));
          expect(handles, `${layout} ${style}`).toHaveLength(6);
          const safeW = 1080 * 0.78;
          const pillPoints = points.filter((pt) => pt.y > 0 && pt.y < 1920);
          for (const edge of [...handles.flatMap((d) => [d.left, d.right]), ...pillPoints.map((pt) => pt.x)]) {
            expect(edge, `${layout} ${style}`).toBeGreaterThanOrEqual((1080 - safeW) / 2 - 1);
            expect(edge, `${layout} ${style}`).toBeLessThanOrEqual((1080 + safeW) / 2 + 1);
          }
          expect(new Set(handles.map((d) => Math.round(d.y))).size, `${layout} ${style}`).toBeGreaterThan(1);
        }
      }
    });

    it('cuts a single handle wider than the frame instead of overrunning it', () => {
      const { ctx, texts } = recorder();
      drawCreditsOutro(ctx, { width: 1080, height: 1920, t: 5, durationSec: 10, credits: credit({ socials: [{ platform: 'web', handle: 'x'.repeat(60) }] }) });
      const handle = texts.find((d) => d.text.startsWith('xxx'));
      expect(handle.text.endsWith('…')).toBe(true);
      expect(handle.right).toBeLessThanOrEqual(1080 * 0.89);
    });

    it('stays self-contained when inlined by toString(), as the render page does', () => {
      const { ctx, texts } = recorder();
      const fonts = { title: { family: 'T', weight: '700' }, body: { family: 'B', weight: '100 900' }, condensed: { family: 'C', weight: '700' }, mono: { family: 'M', weight: '500' } };
      const inlined = runInNewContext(`(() => { const CREDITS_OUTRO_FONTS = ${JSON.stringify(fonts)}; ${drawCreditsOutro.toString()}; return drawCreditsOutro; })()`);
      inlined(ctx, { width: 1280, height: 720, t: 5, durationSec: 10, credits: credit({ style: 'mtv-broadcast', title: 'Example', lines, socials: [{ platform: 'x', handle: '@a' }] }) });
      expect(texts.some((d) => d.text === '@a')).toBe(true);
    });
  });
});
