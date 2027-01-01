import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import {
  FILM_LOOK_CONTROLS, FILM_LOOK_GATE_FORMATS, FILM_LOOK_PRESET_CATEGORIES, FILM_LOOK_PRESETS, FILM_LOOK_STOCK_TYPES,
  describeFilmLook, filmLookExactFrameAttributes, filmLookFilterMarkup, filmLookMotionFrameStyle, filmLookMotionLayers,
  filmLookMotionStaticLayers, filmLookFromInput, filmLookPreset, filmLookRuntimeSource,
  hasFilmLookDisplay, isFilmLookNeutral, normalizeFilmLook, sameFilmLook, scaleFilmLook,
} from './filmLook.js';
import { filmLookSchema } from './filmLookValidation.js';

describe('film look settings', () => {
  it('normalizes any input to one bounded record and tells a neutral look from an active one', () => {
    expect(normalizeFilmLook(null)).toBeNull();
    expect(normalizeFilmLook('vhs')).toBeNull();
    const look = normalizeFilmLook({ preset: 'nope', grain: 4, exposure: -9, halationColor: 'red', grainColor: 'yes', bogus: 1, defocus: 0.123456, scanPitch: 9, tubeAperture: 1 });
    expect(look).toMatchObject({ version: 1, preset: 'custom', grain: 1, exposure: -1, halationColor: '#ff5a1f', grainColor: false, defocus: 0.12 });
    expect(look).not.toHaveProperty('bogus');
    expect(Object.keys(look).sort()).toEqual(['preset', 'version', ...FILM_LOOK_CONTROLS.map((c) => c.id)].sort());
    expect(isFilmLookNeutral(null)).toBe(true);
    expect(isFilmLookNeutral(filmLookPreset('none'))).toBe(true);
    // Grain size alone shapes nothing; a tint alone shapes nothing.
    expect(isFilmLookNeutral({ grainSize: 0.9, castColor: '#00ff00' })).toBe(true);
    expect(isFilmLookNeutral({ grain: 0.1 })).toBe(false);
  });

  it('gives a preset named alone its values on write, and leaves a complete saved look as it is', () => {
    for (const { id } of FILM_LOOK_PRESETS) expect(filmLookFromInput({ preset: id }), id).toEqual(filmLookPreset(id));
    expect(filmLookFromInput({ preset: 'vhs', grain: 0.1 })).toEqual({ ...filmLookPreset('vhs'), grain: 0.1 });
    // A version 1 look saved before newer controls existed keeps its label and gains none of them.
    const saved = { version: 1, preset: 'vhs' };
    for (const control of FILM_LOOK_CONTROLS) if (!control.since && !control.sparse) saved[control.id] = control.def;
    expect(filmLookFromInput(saved)).toEqual(normalizeFilmLook(saved));
    expect(filmLookFromInput(saved)).toMatchObject({ version: 1, preset: 'vhs', tracking: 0 });
    expect(filmLookFromInput({ preset: 'custom', grain: 0.1 })).toEqual(normalizeFilmLook({ preset: 'custom', grain: 0.1 }));
    expect(filmLookFromInput(null)).toBeNull();
  });

  it('every preset round trips through the schema, and Neon rain reads as the 80s reference', () => {
    for (const preset of FILM_LOOK_PRESETS) {
      const look = filmLookPreset(preset.id);
      expect(look.preset).toBe(preset.id);
      expect(normalizeFilmLook(filmLookSchema.parse({ ...preset.values, preset: preset.id })), preset.id).toEqual(look);
      expect(filmLookSchema.parse(look)).toEqual(look);
      expect(isFilmLookNeutral(look)).toBe(preset.id === 'none');
    }
    const words = describeFilmLook(filmLookPreset('neon-rain'));
    expect(words).toMatch(/halation/);
    expect(words).toMatch(/grain/);
    expect(describeFilmLook(filmLookPreset('none'))).toBe('');
    // Prompt words follow the slider, and a modifier's words only appear with its effect.
    expect(describeFilmLook({ saturation: -1 })).toMatch(/monochrome/);
    expect(describeFilmLook({ grainSize: 1 })).toBe('');
  });

  it('preserves the saved parameters and rendered filter of every pre-display preset', () => {
    const legacy = FILM_LOOK_PRESETS.filter(({ id, values }) => id !== 'crt' && (values?.version ?? 1) < 3);
    expect(Object.fromEntries(legacy.map(({ id, values }) => [
      id, createHash('sha256').update(JSON.stringify(values)).update(filmLookFilterMarkup(filmLookPreset(id), { frame: 27 }).filter).digest('hex'),
    ]))).toMatchInlineSnapshot(`
      {
        "16mm": "d853fbb934606b3df0f2e9e8929e7abccb60210e33f1cce8b9260915f8811d5b",
        "cinema-negative": "f6938695b1ec912f913bf6cfc57a88e4b777d80de6166e2d3774a54ad0c59e74",
        "cinematic-analog": "2bce897d7f96ea9840ce352e52bc5d644bba6587e01e573f7e312b6d525427a9",
        "home-movie": "435736371fd7f2506046e57a57a51843e84456db613321f087c8a1fb0420c419",
        "natural-35mm": "4f832c1818f1de01791265f54cfaa0131551810a2f12de5527c14403914e1e31",
        "neon-rain": "dced3fd96030f662ca9975b3b27d557415cd5b630d4b35f65a1a97d4cd9b9019",
        "newsprint": "00583231aeef0d49e51d5947cab414694e38b9c84740f2b52413cd6d973eadd7",
        "none": "60145df2efe8794472ce80d77f5df243f0d39d665ad52325dcf40de21cbb3c1e",
        "pastel-portrait": "f85ac252cf2642dfac4373b3da06f6d9d94d70f78b7dbcaf52deb45a747188d3",
        "polaroid": "e9f004ac98a6745e04b219eb0234c46cbacffbd4931d557e35d9792aff84d5e1",
        "soft-analog": "ae4029d43829cfdf02302c6e0fb1d6bea2dba9b7afbc63718ec278396830f212",
        "super8": "2e395004bb22e2ffba55caa9c10461d4046f5205ece77e27b796d99f7dffe2c3",
        "teal-orange": "6028959fe6f7e899bb250dd64522721aaa883067a187fa4d4ed1ac2ece7c02df",
        "tungsten-night": "5974006fc384618e2d818fb119c9a2206285c9fd114d1c93af0f2df0917b68ac",
        "vhs": "cf16779a34db247734ab86cfbd5d83c2a12d39d30d7c947bc60a905d6c85ca55",
        "warm-negative": "08c57a01f3637d257dcb3569b0a18dcfac714d38f51b66b30fa9c20b8669ae25",
      }
    `);
  });

  it('validates and normalizes CRT controls, including independent tint and shaping values', () => {
    const crt = filmLookPreset('crt');
    expect(filmLookSchema.safeParse(crt).success).toBe(true);
    expect(filmLookSchema.safeParse({ maskType: 'stripe', maskScale: 12 }).success).toBe(false);
    expect(filmLookSchema.safeParse({ maskType: 'slot', maskScale: 49 }).success).toBe(false);
    expect(normalizeFilmLook({ maskType: 'stripe', maskScale: 100 })).toMatchObject({ maskType: 'dot', maskScale: 48 });
    expect(isFilmLookNeutral({ maskType: 'slot', maskScale: 14 })).toBe(true);
    expect(isFilmLookNeutral({ screenTint: '#ffefee' })).toBe(false);
    const clean = scaleFilmLook(crt, 0);
    expect(clean).toMatchObject({ maskType: crt.maskType, maskScale: crt.maskScale, screenTint: '#ffffff' });
    expect(isFilmLookNeutral(clean)).toBe(true);
  });

  it('keeps opt-in display controls out of older settings and their render keys at the defaults', () => {
    const crt = filmLookPreset('crt');
    const restored = normalizeFilmLook({ ...crt, scanPitch: 4, tubeAperture: 0 });
    expect(restored).toEqual(crt);
    expect(createHash('sha256').update(JSON.stringify({ look: restored })).digest('hex').slice(0, 32)).toBe('32f7b9ac03b5b1b016cf7442a26289e8');
    expect(createHash('sha256').update(filmLookFilterMarkup(restored, { frame: 27 }).filter).digest('hex')).toBe('ef8805140029719be147f57ce3b35afbf92c8a48a306685d85de53623abf92d8');
    expect(filmLookSchema.safeParse({ scanPitch: 33 }).success).toBe(false);
    expect(filmLookSchema.safeParse({ tubeAperture: 1.1 }).success).toBe(false);
    expect(isFilmLookNeutral({ scanPitch: 10 })).toBe(true);
    expect(hasFilmLookDisplay({ scanPitch: 10 })).toBe(false);
    expect(hasFilmLookDisplay({ tubeAperture: 1 })).toBe(true);
    const look = normalizeFilmLook(filmLookSchema.parse({ scanlines: 0.8, scanPitch: 11, tubeAperture: 1 }));
    expect(scaleFilmLook(look, 0.5)).toMatchObject({ scanlines: 0.4, scanPitch: 11, tubeAperture: 0.5 });
    expect(isFilmLookNeutral(scaleFilmLook(look, 0))).toBe(true);
  });

  it('refuses unknown keys and out-of-range values at the schema', () => {
    expect(filmLookSchema.safeParse({ grain: 0.5, sharpen: 1 }).success).toBe(false);
    expect(filmLookSchema.safeParse({ grain: 1.5 }).success).toBe(false);
    expect(filmLookSchema.safeParse({ castColor: 'green' }).success).toBe(false);
    expect(filmLookSchema.safeParse({ preset: 'polaroid', grain: 0.5, grainColor: true }).success).toBe(true);
    expect(filmLookSchema.safeParse({ version: 3 }).success).toBe(true);
    expect(filmLookSchema.safeParse({ version: 4 }).success).toBe(false);
    expect(normalizeFilmLook({ version: 4, grain: 0.5 })).toBeNull();
    expect(filmLookSchema.safeParse({ stockType: 'kodak-2383', gateFormat: 'super8' }).success).toBe(true);
    expect(filmLookSchema.safeParse({ stockType: 'bogus-stock' }).success).toBe(false);
    expect(filmLookSchema.safeParse({ gateFormat: '70mm' }).success).toBe(false);
  });

  it('scales a look toward clean: effects shrink, shaping values stay, and the amount is clamped', () => {
    const vhs = { ...filmLookPreset('vhs'), scanPitch: 6, tubeAperture: 0.87 };
    expect(isFilmLookNeutral(scaleFilmLook(vhs, 0))).toBe(true);
    expect(sameFilmLook(scaleFilmLook(vhs, 1), vhs)).toBe(true);
    const fifth = scaleFilmLook(vhs, 0.2);
    for (const control of FILM_LOOK_CONTROLS) {
      if (control.type || control.modifier) expect(fifth[control.id]).toBe(vhs[control.id]);
      // A scaled value lands on its control's step, like any normalized value.
      else expect(Math.abs(fifth[control.id] - vhs[control.id] * 0.2)).toBeLessThanOrEqual(control.step / 2 + 1e-9);
    }
    expect(sameFilmLook(scaleFilmLook(vhs, 3), vhs)).toBe(true);
    expect(isFilmLookNeutral(scaleFilmLook(vhs, -1))).toBe(true);
    expect(scaleFilmLook(null, 0.5)).toBeNull();
  });
});

describe('film look filter markup', () => {
  it('preserves legacy tone behavior and uses a monotonic shoulder/toe only for the new recipes', () => {
    const old = normalizeFilmLook({ version: 1, contrast: 0.1, grain: 0.2 });
    expect(old.version).toBe(1);
    expect(filmLookFilterMarkup(old).filter).not.toContain('type="table"');
    const look = filmLookPreset('natural-35mm');
    expect(look.version).toBe(2);
    const markup = filmLookFilterMarkup(look).filter;
    const values = /tableValues="([^"]+)"/.exec(markup)[1].split(' ').map(Number);
    expect(values).toHaveLength(256);
    expect(values[0]).toBe(0);
    expect(values[255]).toBeLessThan(1);
    expect(values[255]).toBeGreaterThan(0.8);
    expect(values.every((v, i) => i === 0 || v >= values[i - 1])).toBe(true);
    expect(values[128]).toBeCloseTo(128 / 255, 3);
    expect(markup).toContain('in2="SourceGraphic" operator="in"');
    expect(normalizeFilmLook({ ...old, shoulder: 0.5 }).version).toBe(2);
    expect(sameFilmLook({ version: 1, halation: 0.3 }, { version: 2, halation: 0.3 })).toBe(false);
  });
  it('bends each channel its own way for dye crossover while black, gray and white stay put', () => {
    const tables = (look) => [...filmLookFilterMarkup(normalizeFilmLook(look)).filter.matchAll(/tableValues="([^"]+)"/g)]
      .map((m) => m[1].split(' ').map(Number));
    const [r, g, b] = tables({ crossover: 1 });
    expect(normalizeFilmLook({ crossover: 1 }).version).toBe(2);
    for (const channel of [r, g, b]) {
      expect(channel[0]).toBe(0);
      expect(channel[255]).toBe(1);
      expect(channel.every((v, i) => i === 0 || v >= channel[i - 1])).toBe(true);
    }
    // Positive: cyan-green shadows, amber highlights; negative mirrors it.
    expect(b[50]).toBeGreaterThan(r[50]);
    expect(r[205]).toBeGreaterThan(b[205]);
    const [rn, , bn] = tables({ crossover: -1 });
    expect(rn[50]).toBeGreaterThan(bn[50]);
    // No crossover keeps the single shared response the earlier recipes drew.
    const [sr, sg, sb] = tables({ version: 2, shoulder: 0.5 });
    expect(sr).toEqual(sg);
    expect(sg).toEqual(sb);
  });

  it('keeps the version-1 light leak and fogs a version-2 leak in from the frame edge', () => {
    const v1 = filmLookFilterMarkup(normalizeFilmLook({ leak: 0.5 }), { width: 1000, height: 500 }).filter;
    expect(v1).toContain('x="620" y="-100" width="300" height="700"');
    const v2 = filmLookFilterMarkup(normalizeFilmLook({ version: 2, leak: 0.5 }), { width: 1000, height: 500 }).filter;
    expect(v2).not.toContain('x="620"');
    expect(v2).toContain('x="860"');
  });

  it('is self-contained, inactive for a neutral look, and a pure function of the frame', () => {
    // The preview and render pages receive this function by toString(): a module-scope reference would throw here.
    const standalone = new Function(`return (${filmLookFilterMarkup.toString()});`)();
    expect(standalone(filmLookPreset('vhs'), { frame: 3 }).filter).toBe(filmLookFilterMarkup(filmLookPreset('vhs'), { frame: 3 }).filter);

    expect(filmLookFilterMarkup(filmLookPreset('none'), { frame: 1 }).active).toBe(false);
    expect(filmLookFilterMarkup(null).active).toBe(false);

    const look = filmLookPreset('super8');
    const a = filmLookFilterMarkup(look, { frame: 10, width: 1920, height: 1080 });
    const again = filmLookFilterMarkup(look, { frame: 10, width: 1920, height: 1080 });
    const b = filmLookFilterMarkup(look, { frame: 11, width: 1920, height: 1080 });
    expect(a.active).toBe(true);
    expect(a.filter).toBe(again.filter);
    expect(a.filter).not.toBe(b.filter);
    expect(a.css).toBe('url(#portos-film-look)');
    expect(a.svg).toContain(`id="portos-film-look"`);
    // Time-free looks draw the same filter at every frame, so a still is one bake.
    const still = normalizeFilmLook({ defocus: 0.5, fade: 0.5, vignette: 0.5 });
    expect(filmLookFilterMarkup(still, { frame: 0 }).filter).toBe(filmLookFilterMarkup(still, { frame: 500 }).filter);
  });

  it('scales radii with the filtered element so a phone preview, the render and a 4K still read alike', () => {
    const look = normalizeFilmLook({ defocus: 0.5 });
    const phone = /stdDeviation="([\d.]+)"/.exec(filmLookFilterMarkup(look, { width: 390, height: 219 }).filter)[1];
    const render = /stdDeviation="([\d.]+)"/.exec(filmLookFilterMarkup(look, { width: 1920, height: 1080 }).filter)[1];
    expect(Number(render) / Number(phone)).toBeCloseTo(1920 / 390, 1);
  });

  it('only emits the primitives a control turns on', () => {
    const grainOnly = filmLookFilterMarkup(normalizeFilmLook({ grain: 0.4 }), {}).filter;
    expect(grainOnly).toContain('feTurbulence');
    expect(grainOnly).not.toContain('feGaussianBlur');
    const glowOnly = filmLookFilterMarkup(normalizeFilmLook({ halation: 0.4, halationColor: '#00ff00' }), {}).filter;
    expect(glowOnly).toContain('feGaussianBlur');
    expect(glowOnly).not.toContain('feTurbulence');
    expect(glowOnly).toContain('0 1 0 0 0'); // the halation tint row for pure green
  });
});

describe('film look runtime', () => {
  // Catches motion mode retaining the per-frame SVG chain or pause failing to restore render parity.
  it('switches the inlined page runtime between cheap reusable motion layers and the exact seek filter', () => {
    const element = () => ({
      style: { filter: '', transform: '' }, dataset: {}, children: [], isConnected: false,
      setAttribute() {},
      getContext: () => ({ fillRect() {}, createPattern() {} }),
      get lastElementChild() { return this.children.at(-1); },
      appendChild(child) { child.remove(); this.children.push(child); child.parent = this; child.parentNode = this; child.isConnected = true; },
      insertBefore(child, before) { child.remove(); this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child); child.parent = this; child.parentNode = this; child.isConnected = true; },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.isConnected = false; },
    });
    const root = Object.assign(element(), { clientWidth: 390, clientHeight: 219 });
    root.style.transform = 'scale(0.9)';
    const context = { document: { documentElement: root, body: root, readyState: 'complete', createElement: element, createElementNS: element }, addEventListener() {} };
    context.window = context;
    const look = filmLookPreset('vhs');
    runInNewContext(filmLookRuntimeSource(look), context);
    const api = context.__portosFilmLook;
    context.portosComposition = { fps: 30, seek: (t) => t };
    context.portosComposition.seek(0.4);
    const exact = filmLookFilterMarkup(look, { frame: 12, width: 390, height: 219 });
    expect(root.style.filter).toBe(exact.css);
    expect(root.children[0].innerHTML).toBe('<defs>' + exact.filter + '</defs>');
    api.playback(true);
    expect(root.style.filter).not.toContain('url(');
    const overlays = root.lastElementChild;
    const grain = overlays.children.find((child) => child.dataset.filmLookLayer === 'grain');
    const canvas = grain.children[0];
    const originalShift = canvas.style.transform;
    context.portosComposition.seek(0.5);
    expect(root.lastElementChild).toBe(overlays);
    expect(overlays.children.find((child) => child.dataset.filmLookLayer === 'grain')).toBe(grain);
    expect(grain.children[0]).toBe(canvas);
    expect(canvas.style.transform).not.toBe(originalShift);
    expect(overlays.style.cssText).toContain('display:contents;pointer-events:none');
    expect(overlays.children.every((child) => child.style.zIndex === '2147483647')).toBe(true);
    expect(overlays.children.every((child) => child.style.pointerEvents === 'none')).toBe(true);
    api.playback(false);
    expect(root.style.filter).toBe(exact.css);
    expect(root.style.transform).toBe('scale(0.9)');
    expect(overlays.isConnected).toBe(false);
    expect(root.lastElementChild.innerHTML).toBe('<defs>' + filmLookFilterMarkup(look, { frame: 15, width: 390, height: 219 }).filter + '</defs>');
    api.playback(true);
    api.apply(null);
    expect(root.style.filter).toBe('');
    expect(root.style.transform).toBe('scale(0.9)');
    expect(root.children).toHaveLength(0);
  });

  it('carries the markup, the starting look and the composition seek hook into a page', () => {
    const source = filmLookRuntimeSource({ grain: 0.3, preset: 'custom' });
    expect(source).toContain('function filmLookFilterMarkup');
    expect(source).toContain('"grain":0.3');
    expect(source).toContain("'portosComposition'");
    expect(source).toContain('__portosFilmLook');
    expect(filmLookRuntimeSource(null)).toContain('let look = null;');
  });
});

describe('film look motion layers', () => {
  // Uniquely catches an SVG filter coming back into the playing picture (a browser re-runs it over
  // every decoded video frame: 30 fps → under 1 on a phone after #11215) and the stages leaving the render's order.
  it('turns the look into CSS filter functions and blended overlays, with the noise as tiles shifted per frame', () => {
    const look = normalizeFilmLook({ defocus: 0.3, halation: 0.4, contrast: -0.2, fade: 0.3, saturation: 0.15, warmth: 0.2, cast: 0.2, castColor: '#b9c04a', grain: 0.6, grainSize: 0.5, tapeNoise: 0.5, vignette: 0.4, leak: 0.3, weave: 0.5 });
    const motion = filmLookMotionLayers(look, { frame: 12, width: 390, height: 219 });
    expect(motion.filter).toMatch(/^blur\([\d.]+px\) brightness\([\d.]+\) contrast\([\d.]+\) saturate\(1\.15\)$/);
    expect(motion.filter).not.toContain('url(');
    expect(motion.transform).toMatch(/^translate\(-?[\d.]+px, -?[\d.]+px\)$/);
    expect(motion.overlays.map((layer) => [layer.key, layer.kind, layer.blend])).toEqual([
      ['warmth', 'flat', 'soft-light'], ['cast', 'flat', 'soft-light'], ['grain', 'tile', 'overlay'], ['tape', 'tile', 'soft-light'], ['vignette', 'gradient', 'normal'], ['leak', 'gradient', 'screen'],
    ]);
    const grain = motion.overlays.find((layer) => layer.key === 'grain');
    expect(grain).toMatchObject({ opacity: 0.6, size: [256, 256] });
    expect(decodeURIComponent(grain.image)).toContain('<feTurbulence type="fractalNoise"');
    expect(decodeURIComponent(grain.image)).toContain('stitchTiles="stitch"');
    expect(motion.overlays.find((layer) => layer.key === 'cast')).toMatchObject({ color: '#b9c04a', opacity: 0.2 });
    expect(motion.overlays.find((layer) => layer.key === 'tape')).toMatchObject({ opacity: 0.4, size: [390, 128] });
    expect(motion.overlays.find((layer) => layer.key === 'vignette').gradient).toContain('rgba(0,0,0,0.4) 100%');
    // The tone transfer matches the render's: brightness(b) then contrast(k) = slope·v + intercept.
    const [, b, k] = /brightness\(([\d.]+)\) contrast\(([\d.]+)\)/.exec(motion.filter).map(Number);
    const c = 1 - 0.2 * 0.8; const s = 1 - 0.28 * 0.3;
    expect(b * k).toBeCloseTo(c * s, 3);
    expect((1 - k) / 2).toBeCloseTo(s * ((1 - c) / 2) + 0.2 * 0.3, 3);
    // Frames shift the tiles and drift the leak; the tile images stay the same, so they rasterize once.
    const next = filmLookMotionLayers(look, { frame: 13, width: 390, height: 219 });
    const grainNext = next.overlays.find((layer) => layer.key === 'grain');
    expect(grainNext.shift).not.toEqual(grain.shift);
    expect(grainNext.image).toBe(grain.image);
    expect(next.transform).not.toBe(motion.transform);
    expect(filmLookMotionLayers(look, { frame: 12, width: 390, height: 219 })).toEqual(motion);
  });

  it('carries only what a look uses, and is null for a neutral one', () => {
    const flat = filmLookMotionLayers({ saturation: -0.4 }, {});
    expect(flat).toEqual({ filter: 'saturate(0.6)', transform: null, overlays: [] });
    expect(filmLookMotionLayers({ grain: 0.3 }, {}).filter).toBeNull();
    expect(filmLookMotionLayers(filmLookPreset('none'), {})).toBeNull();
    expect(filmLookMotionLayers(null)).toBeNull();
  });
});

// Uniquely catches a weave/flicker speed that re-times the picture instead of
// reshaping its drift, a saved look changing when it predates the speeds, and
// the cheap playing layers drifting at a different speed from the exact filter.
describe('continuous film motion speed', () => {
  const offset = (look, frame) => /<feOffset [^>]*dx="([^"]+)" dy="([^"]+)"/.exec(filmLookFilterMarkup(normalizeFilmLook(look), { frame }).filter).slice(1);
  const slope = (look, frame) => /slope="([^"]+)"/.exec(filmLookFilterMarkup(normalizeFilmLook(look), { frame }).filter)[1];

  it('keeps a look saved before the speeds drawing what it always drew', () => {
    // Pinned from the renderer before the speed controls existed.
    expect(offset({ weave: 0.4 }, 7)).toEqual(['2.1564', '-0.4225']);
    expect(slope({ flicker: 0.5 }, 7)).toBe('1.0406');
    expect(normalizeFilmLook({ weave: 0.4 })).toMatchObject({ weaveRate: 1, flickerRate: 1 });
  });

  it('scales time, not the song: half speed reaches frame n\'s drift on frame 2n, in the filter and the playing layers', () => {
    expect(offset({ weave: 0.4, weaveRate: 0.5 }, 20)).toEqual(offset({ weave: 0.4 }, 10));
    expect(offset({ weave: 0.4, weaveRate: 2 }, 5)).toEqual(offset({ weave: 0.4 }, 10));
    expect(filmLookMotionLayers({ weave: 0.4, weaveRate: 0.5 }, { frame: 20 }).transform).toBe(filmLookMotionLayers({ weave: 0.4 }, { frame: 10 }).transform);
    // A slow flicker holds each frame's exposure at every other frame and glides between them.
    expect(slope({ flicker: 0.5, flickerRate: 0.5 }, 14)).toBe(slope({ flicker: 0.5 }, 7));
    const between = Number(slope({ flicker: 0.5, flickerRate: 0.5 }, 15));
    const [a, b] = [slope({ flicker: 0.5 }, 7), slope({ flicker: 0.5 }, 8)].map(Number).sort((x, y) => x - y);
    expect(between).toBeGreaterThanOrEqual(a);
    expect(between).toBeLessThanOrEqual(b);
    expect(filmLookMotionLayers({ flicker: 0.5, flickerRate: 0.5 }, { frame: 14 }).filter).toBe(filmLookMotionLayers({ flicker: 0.5 }, { frame: 7 }).filter);
  });

  it('is off at zero strength whatever the speed, keeps the speed through the strength slider, and bounds it at the schema', () => {
    expect(isFilmLookNeutral({ weaveRate: 3, flickerRate: 0.1 })).toBe(true);
    expect(filmLookFilterMarkup(normalizeFilmLook({ weave: 0, weaveRate: 2 })).active).toBe(false);
    expect(scaleFilmLook({ weave: 0.6, weaveRate: 0.5 }, 0.5)).toMatchObject({ weave: 0.3, weaveRate: 0.5 });
    expect(filmLookSchema.safeParse({ weave: 0.3, weaveRate: 0.6, flicker: 0.2, flickerRate: 0.5 }).success).toBe(true);
    expect(filmLookSchema.safeParse({ weaveRate: 0 }).success).toBe(false);
    expect(filmLookSchema.safeParse({ flickerRate: 2 }).success).toBe(false);
  });

  it('starts a home movie gently: a breathing flicker, never a strobe', () => {
    const look = filmLookPreset('home-movie');
    expect(look.flicker).toBeLessThanOrEqual(0.2);
    expect(look.flickerRate).toBeLessThan(1);
  });

  it('never shakes the frame unless asked: no preset turns frame shake on', () => {
    // A wobbling frame reads as camera shake on footage, so picking a look must not add it.
    expect(FILM_LOOK_PRESETS.filter((preset) => filmLookPreset(preset.id).weave > 0).map((preset) => preset.id)).toEqual([]);
    expect(FILM_LOOK_CONTROLS.find((control) => control.id === 'weave')).toMatchObject({ label: 'Frame shake', def: 0 });
  });
});

describe('version 3 photochemical film stocks and effects', () => {
  it('promotes any version-3 control to version 3 and keeps modifiers neutral without their parent', () => {
    expect(normalizeFilmLook({ bloom: 0.3 }).version).toBe(3);
    expect(normalizeFilmLook({ filmStock: 0.8, stockType: 'vision3-500t' }).version).toBe(3);
    expect(normalizeFilmLook({ colorDensity: 0.4 }).version).toBe(3);
    expect(normalizeFilmLook({ dust: 0.25 }).version).toBe(3);
    expect(normalizeFilmLook({ scratches: 0.2 }).version).toBe(3);
    expect(normalizeFilmLook({ gateBorder: 0.8, gateFormat: '16mm' }).version).toBe(3);
    expect(normalizeFilmLook({ breath: 0.3 }).version).toBe(3);
    expect(normalizeFilmLook({ filmResolution: 0.4 }).version).toBe(3);
    // Modifiers alone keep the look neutral.
    expect(isFilmLookNeutral({ stockType: 'trix-bw', gateFormat: '35mm', bloomThreshold: 0.5, grainRoughness: 0.9 })).toBe(true);
    expect(normalizeFilmLook({ stockType: 'nope', gateFormat: 'nope' })).toMatchObject({ stockType: 'vision3-250d', gateFormat: 'super8' });
    expect(FILM_LOOK_PRESET_CATEGORIES.map((c) => c.id)).toEqual(['stock-35mm', 'camera-16mm', 'camera-super8', 'analog']);
    expect(FILM_LOOK_STOCK_TYPES.length).toBeGreaterThanOrEqual(10);
    expect(FILM_LOOK_GATE_FORMATS.map((f) => f.id)).toEqual(['super8', '16mm', '35mm']);
  });

  it('ships Kodak 35mm, 16mm and Super 8 presets that render self-contained filters and readable prompt words', () => {
    const v3Presets = FILM_LOOK_PRESETS.filter((preset) => preset.values?.version === 3);
    expect(v3Presets.length).toBeGreaterThanOrEqual(17);
    const standalone = new Function(`return (${filmLookFilterMarkup.toString()});`)();
    for (const preset of v3Presets) {
      const look = filmLookPreset(preset.id);
      expect(look.version).toBe(3);
      expect(preset.category).toBeTruthy();
      expect(standalone(look, { frame: 17, width: 640, height: 360 }).filter).toBe(
        filmLookFilterMarkup(look, { frame: 17, width: 640, height: 360 }).filter,
      );
      expect(describeFilmLook(look).length).toBeGreaterThan(10);
    }
    expect(describeFilmLook(filmLookPreset('kodak-vision3-500t'))).toMatch(/Vision3 500T/);
    expect(describeFilmLook(filmLookPreset('super8-trix'))).toMatch(/Tri-X/);
    expect(describeFilmLook(filmLookPreset('super8-trix'))).toMatch(/Super 8/);
  });

  it('emits v3 bloom, dual-zone halation, subtractive density, tonal grain, dust, scratches and projector gate markup', () => {
    const look = normalizeFilmLook({
      version: 3, filmStock: 1, stockType: 'kodak-2383', colorDensity: 0.5, filmResolution: 0.3,
      bloom: 0.5, bloomThreshold: 0.7, bloomSpread: 0.5,
      halation: 0.5, halationThreshold: 0.6, halationSpread: 0.4,
      grain: 0.4, grainSize: 0.5, grainRoughness: 0.6, grainHighlights: 0.4,
      dust: 0.4, scratches: 0.6, gateBorder: 1, gateFormat: 'super8', breath: 0.3,
    });
    const filter = filmLookFilterMarkup(look, { frame: 17, width: 640, height: 360 }).filter;
    expect(filter).toContain('mode="multiply"');
    expect(filter).toContain('mode="screen"');
    expect(filter).toContain('mode="overlay"');
    expect(filter).toContain('type="table"');
    expect(filter).toContain('#f2ebe0'); // Super 8 sprocket perforation
    // 16mm gate emits aperture without Super 8 sprocket.
    const gate16 = filmLookFilterMarkup(normalizeFilmLook({ gateBorder: 1, gateFormat: '16mm' }), { width: 640, height: 360 }).filter;
    expect(gate16).not.toContain('#f2ebe0');
    expect(gate16).toContain('slope="3.2"');
  });

  it('translates v3 effects into lightweight playback motion layers without SVG url filters', () => {
    const look = filmLookPreset('super8-vision3-500t');
    const motion = filmLookMotionLayers(look, { frame: 24, width: 640, height: 360 });
    expect(motion).not.toBeNull();
    expect(motion.filter).not.toContain('url(');
    const keys = motion.overlays.map((layer) => layer.key);
    expect(keys).toContain('grain');
    expect(keys).toContain('dust');
    expect(keys).toContain('gate');
    expect(motion.overlays.find((layer) => layer.key === 'gate').gradient).toContain('242,235,224');
  });
});

describe('memoized static markup and per-frame patch helpers', () => {
  const patchAnnotatedFilter = (annotatedFilter, attrs) => {
    let out = annotatedFilter;
    for (const [key, values] of Object.entries(attrs)) {
      out = out.replace(new RegExp(`(<[A-Za-z]+[^>]*data-fl="${key}"[^>]*>)`), (tag) => {
        let next = tag;
        for (const [attr, val] of Object.entries(values)) {
          next = next.replace(new RegExp(`\\b${attr}="[^"]*"`), `${attr}="${val}"`);
        }
        return next;
      });
    }
    return out;
  };

  it('patches an annotated exact-mode v3 SVG filter to byte parity across frames without rebuilding LUTs', () => {
    const look = normalizeFilmLook({
      version: 3, filmStock: 0.9, stockType: 'kodak-2383', shoulder: 0.3, toe: 0.2,
      bloom: 0.3, halation: 0.4, exposure: 0.1, contrast: 0.15, fade: 0.1, warmth: 0.05, tint: -0.04,
      weave: 0.5, weaveRate: 1.2, flicker: 0.35, flickerRate: 0.6, breath: 0.4,
      grain: 0.5, grainSize: 0.4, grainRoughness: 0.6, dust: 0.3, scratches: 0.45,
      tapeNoise: 0.25, tracking: 0.3, vignette: 0.2, leak: 0.4, gateBorder: 0.7,
    });
    expect(filmLookFilterMarkup(look, { frame: 0, width: 1280, height: 720 }).filter).not.toContain('data-fl=');
    const base = filmLookFilterMarkup(look, { frame: 0, width: 1280, height: 720, annotate: true });
    expect(base.filter).toContain('data-fl="weave"');
    expect(base.filter).toContain('data-fl="tone-r"');
    expect(base.filter).toContain('data-fl="grain-fine"');
    expect(base.filter).toContain('data-fl="grain-clump"');
    expect(base.filter).toContain('data-fl="dust-white"');
    expect(base.filter).toContain('data-fl="dust-dark"');
    expect(base.filter).toContain('data-fl="scratch-0"');
    expect(base.filter).toContain('data-fl="scratch-sel-0"');
    expect(base.filter).toContain('data-fl="tape"');
    expect(base.filter).toContain('data-fl="tracking-noise"');
    expect(base.filter).toContain('data-fl="tracking-torn"');
    expect(base.filter).toContain('data-fl="leak-glow"');
    expect(base.filter).toContain('data-fl="leak-hot"');
    expect(base.filter).toContain('data-fl="leak-alpha"');

    let sawInactiveScratch = false;
    let sawActiveScratch = false;
    for (const frame of [0, 1, 7, 15, 29, 42, 100]) {
      const attrs = filmLookExactFrameAttributes(look, { frame, width: 1280, height: 720 });
      for (const [k, v] of Object.entries(attrs)) {
        if (!/^scratch-\d+$/.test(k)) continue;
        const slot = k.slice('scratch-'.length);
        if (v.width === '0') {
          sawInactiveScratch = true;
          expect(attrs[`scratch-sel-${slot}`]).toEqual({ k2: '0', k3: '1' });
        } else {
          sawActiveScratch = true;
          expect(attrs[`scratch-sel-${slot}`]).toEqual({ k2: '1', k3: '0' });
        }
      }
      const patched = patchAnnotatedFilter(base.filter, attrs);
      const fresh = filmLookFilterMarkup(look, { frame, width: 1280, height: 720, annotate: true }).filter;
      expect(patched).toBe(fresh);
    }
    expect(sawActiveScratch).toBe(true);
    expect(sawInactiveScratch).toBe(true);
  });

  it('matches v1 exact-mode dynamic attributes for grain, flicker and horizontal leak drift', () => {
    const look = normalizeFilmLook({ version: 1, grain: 0.4, flicker: 0.3, leak: 0.5 });
    const base = filmLookFilterMarkup(look, { frame: 0, width: 1000, height: 500, annotate: true });
    expect(base.filter).not.toContain('data-fl="leak-hot"');
    expect(base.filter).not.toContain('data-fl="grain-clump"');
    for (const frame of [0, 5, 27]) {
      const attrs = filmLookExactFrameAttributes(look, { frame, width: 1000, height: 500 });
      const patched = patchAnnotatedFilter(base.filter, attrs);
      const fresh = filmLookFilterMarkup(look, { frame, width: 1000, height: 500, annotate: true }).filter;
      expect(patched).toBe(fresh);
    }
    expect(filmLookExactFrameAttributes(null)).toEqual({});
  });

  it('splits motion-mode static tile data URLs from per-frame styles with parity across breath sign flips and scratches', () => {
    expect(filmLookMotionStaticLayers(null)).toBeNull();
    expect(filmLookMotionStaticLayers(filmLookPreset('none'))).toBeNull();
    const look = normalizeFilmLook({
      version: 3, defocus: 0.2, exposure: 0.05, contrast: 0.1, fade: 0.12, flicker: 0.25, breath: 0.8,
      warmth: 0.01, tint: -0.01, cast: 0.15, filmStock: 0.8, stockType: 'vision3-250d',
      grain: 0.4, dust: 0.25, scratches: 0.3, tapeNoise: 0.2, vignette: 0.3, leak: 0.35, gateBorder: 0.6, weave: 0.4,
    });
    const stat = filmLookMotionStaticLayers(look, { width: 1280, height: 720 });
    expect(stat.overlays.map((l) => l.key)).toEqual([
      'warmth', 'tint', 'cast', 'stock', 'grain', 'dust', 'scratches', 'tape', 'vignette', 'leak', 'gate',
    ]);
    let sawWarmthPos = false;
    let sawWarmthNeg = false;
    let sawScratchOn = false;
    let sawScratchOff = false;
    for (const frame of [0, 5, 12, 24, 38, 55, 72]) {
      const full = filmLookMotionLayers(look, { frame, width: 1280, height: 720 });
      const dyn = filmLookMotionFrameStyle(look, { frame, width: 1280, height: 720 });
      expect(dyn.filter).toBe(full.filter);
      expect(dyn.transform).toBe(full.transform);
      for (const key of ['grain', 'dust', 'tape']) {
        const fullLayer = full.overlays.find((l) => l.key === key);
        const statLayer = stat.overlays.find((l) => l.key === key);
        expect(statLayer.image).toBe(fullLayer.image);
        expect(dyn.overlays[key].shift).toEqual(fullLayer.shift);
      }
      const fullWarmth = full.overlays.find((l) => l.key === 'warmth');
      if (fullWarmth) {
        expect(dyn.overlays.warmth).toEqual({ color: fullWarmth.color, opacity: fullWarmth.opacity });
        if (fullWarmth.color === '#ff9a3c') sawWarmthPos = true;
        else sawWarmthNeg = true;
      } else {
        expect(dyn.overlays.warmth.opacity).toBe(0);
      }
      const fullScratches = full.overlays.find((l) => l.key === 'scratches');
      if (fullScratches) {
        sawScratchOn = true;
        expect(dyn.overlays.scratches).toEqual({ opacity: 1, gradient: fullScratches.gradient });
      } else {
        sawScratchOff = true;
        expect(dyn.overlays.scratches).toEqual({ opacity: 0, gradient: 'none' });
      }
      const fullLeak = full.overlays.find((l) => l.key === 'leak');
      expect(dyn.overlays.leak).toEqual({ opacity: fullLeak.opacity, gradient: fullLeak.gradient });
    }
    expect(sawWarmthPos).toBe(true);
    expect(sawWarmthNeg).toBe(true);
    expect(sawScratchOn).toBe(true);
    expect(sawScratchOff).toBe(true);
  });
});
