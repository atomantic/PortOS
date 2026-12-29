/**
 * Film look model for music videos and stills: `FILM_LOOK_CONTROLS`, `FILM_LOOK_PRESETS`,
 * normalize/compare/scale helpers and prompt wording for grain, halation, fade and vignette.
 *
 * Film look — the finishing filter a music video (or a single still) is viewed
 * through: soft focus, halation, color bleed, grain, fade, vignette, light
 * leaks, gate weave and the rest of the analog toolbox, as a stack of tunable
 * controls with named presets.
 *
 * ONE implementation serves every surface: an SVG filter (`filmLookFilterMarkup`)
 * that the composition live preview, the final render's browser and the gallery
 * still editor all apply with `filter: url(#…)`. Every effect that varies over
 * time (grain, weave, flicker, leak drift) is a pure function of the song FRAME,
 * never of RNG state or wall time, so an excerpt, a re-render, the live preview
 * and the four worker browsers of a split render all draw the same frame.
 *
 * `filmLookFilterMarkup` and `filmLookRuntimeSource` are inlined into sandboxed
 * pages by `toString()`, so they must stay self-contained: no references to
 * module scope, no imports. `FILM_LOOK_CONTROLS` is the single table the UI, the
 * Zod schema (`filmLookValidation.js`) and the normalizer are built from.
 */

export const FILM_LOOK_VERSION = 1;

export const FILM_LOOK_GROUPS = Object.freeze([
  { id: 'focus', label: 'Focus & glow' },
  { id: 'color', label: 'Color & stock' },
  { id: 'texture', label: 'Texture & damage' },
  { id: 'frame', label: 'Frame & gate' },
  { id: 'display', label: 'Display' },
  { id: 'motion', label: 'Motion & breath',
    hint: 'Runs under every frame. Timed film events (gate jumps, shutter blinks, a leak at a moment) are set on each shot\'s Effects.' },
]);

export const FILM_LOOK_PRESET_CATEGORIES = Object.freeze([
  { id: 'stock-35mm', label: '35mm Film Stocks' },
  { id: 'camera-16mm', label: '16mm' },
  { id: 'camera-super8', label: 'Super 8' },
  { id: 'analog', label: 'Analog & Stylized' },
]);

export const FILM_LOOK_STOCK_TYPES = Object.freeze([
  { id: 'vision3-50d', label: 'Kodak Vision3 50D (5203)' },
  { id: 'vision3-250d', label: 'Kodak Vision3 250D (5207)' },
  { id: 'vision3-500t', label: 'Kodak Vision3 500T (5219)' },
  { id: 'kodak-2383', label: 'Kodak 2383 Cinema Print' },
  { id: 'ektachrome-100d', label: 'Kodak Ektachrome 100D (7294)' },
  { id: 'portra-400', label: 'Kodak Portra 400' },
  { id: 'kodachrome-64', label: 'Kodachrome 64' },
  { id: 'fuji-eterna', label: 'Fujifilm Eterna 250D' },
  { id: 'trix-bw', label: 'Kodak Tri-X (B&W)' },
  { id: 'double-x-bw', label: 'Eastman Double-X (B&W)' },
]);

export const FILM_LOOK_GATE_FORMATS = Object.freeze([
  { id: 'super8', label: 'Super 8 + sprocket' },
  { id: '16mm', label: '16mm gate' },
  { id: '35mm', label: '35mm gate' },
]);

// Controls are sliders (`min`/`max`/`step`, `def` default), colors, toggles or selects.
// `term` and `words` provide the vocabulary for requesting the same effect from
// an image or video model.
export const FILM_LOOK_CONTROLS = Object.freeze([
  { id: 'defocus', group: 'focus', label: 'Soft focus', term: 'defocus · missed focus', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'How far the whole picture sits from sharp. Lenses, not post, call this missed focus.',
    words: (v) => (v > 0.6 ? 'heavily out of focus, dreamy missed focus' : v > 0.3 ? 'soft focus, slightly out of focus' : 'gently softened focus') },
  { id: 'diffusion', group: 'focus', label: 'Diffusion', term: 'Pro-Mist · glow filter', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'A glass diffusion filter: light spreads into a soft glow while edges stay readable.',
    words: (v) => (v > 0.5 ? 'heavy diffusion filter glow, blooming soft light' : 'subtle Pro-Mist diffusion, soft glowing light') },
  { id: 'bloom', group: 'focus', label: 'Bloom', term: 'highlight bloom · optical glow', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Optical highlight bloom: bright light sources and speculars glow in their own color while shadows stay deep and clean.',
    words: (v) => (v > 0.5 ? 'silky optical highlight bloom, glowing bright windows and practical lights' : 'gentle film highlight bloom') },
  { id: 'bloomThreshold', group: 'focus', label: 'Bloom threshold', term: 'highlight cutoff', min: 0.2, max: 0.95, step: 0.01, def: 0.72, modifier: 'bloom', since: 3,
    hint: 'How bright a tone must be before it blooms. High keeps bloom strictly on practicals, skies and speculars.' },
  { id: 'bloomSpread', group: 'focus', label: 'Bloom spread', term: 'optical scatter reach', min: 0, max: 1, step: 0.01, def: 0.45, modifier: 'bloom', since: 3,
    hint: 'How far the highlight bloom reaches across the frame. Low gives a tight silky sheen; high creates an atmospheric halo.' },
  { id: 'halation', group: 'focus', label: 'Halation', term: 'halation · highlight bloom', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Film lets bright light bounce back through the emulsion: warm halos around lamps, signs and skin highlights.',
    words: (v) => (v > 0.5 ? 'strong red-orange halation around highlights, blooming neon' : 'soft halation around light sources') },
  { id: 'halationThreshold', group: 'focus', label: 'Halation threshold', term: 'source limiter', min: 0.2, max: 0.95, step: 0.01, def: 0.62, modifier: 'halation', since: 3,
    hint: 'Brightness cutoff for red-layer bounce. Higher values restrict halation to bright practicals and high-contrast edges.' },
  { id: 'halationSpread', group: 'focus', label: 'Halation spread', term: 'halation size · emulsion scatter', min: 0, max: 1, step: 0.01, def: 0, modifier: 'halation', since: 2,
    hint: 'How far the halo reaches past the highlight. Low hugs the edge like fine-grain stock; high blooms across the frame like a cine print.',
    words: (v) => (v > 0.5 ? 'wide blooming halation' : 'tight halation hugging bright edges') },
  { id: 'halationColor', group: 'focus', label: 'Halation color', term: 'halation tint', type: 'color', def: '#ff5a1f',
    hint: 'Film halation is red-orange (the anti-halation layer passes red). Change it for a stylized glow.' },
  { id: 'filmResolution', group: 'focus', label: 'Gauge softness', term: 'film resolution · acutance', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Softens crisp digital micro-edges to match real 35mm, 16mm or Super 8 optical resolution without heavy defocus.',
    words: (v) => (v > 0.5 ? 'soft Super 8 optical resolution, gentle vintage film acutance' : 'organic 16mm film acutance, subtly softened digital edges') },
  { id: 'chroma', group: 'focus', label: 'Color fringing', term: 'chromatic aberration', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'A cheap lens focuses red and blue at different points: colored fringes at edges, strongest off-center.',
    words: () => 'chromatic aberration, color fringing at edges, cheap lens' },
  { id: 'edgeSoftness', group: 'focus', label: 'Lens fall-off', term: 'soft corners · vintage lens', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Sharp in the middle, softer toward the edges: an old fast lens wide open, which also reads as shallow depth of field.',
    words: (v) => (v > 0.5 ? 'vintage lens wide open, soft swirling edges, shallow depth of field' : 'vintage lens, gently soft corners') },
  { id: 'smear', group: 'focus', label: 'Tape softness', term: 'horizontal smear · VHS resolution', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Videotape keeps vertical detail but loses horizontal detail, so edges smear sideways and fine texture goes mushy.',
    words: (v) => (v > 0.5 ? 'smeary low-resolution VHS picture' : 'soft analog video picture') },
  { id: 'bleed', group: 'focus', label: 'Color bleed', term: 'chroma smear · VHS bleed', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Tape and broadcast carry color at lower resolution than brightness, so colors smear sideways past their edges.',
    words: (v) => (v > 0.5 ? 'heavy VHS color bleed, smeared chroma' : 'slight analog color bleed') },

  { id: 'filmStock', group: 'color', label: 'Film stock', term: 'emulsion dye profile', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Photochemical dye matrix and tonal curve modeled after real motion picture and reversal film stocks.',
    words: (v) => (v > 0.5 ? 'authentic photochemical cinema film stock color science' : 'subtle cinema film stock color response') },
  { id: 'stockType', group: 'color', label: 'Emulsion stock', type: 'select', modifier: 'filmStock', def: 'vision3-250d', since: 3,
    options: FILM_LOOK_STOCK_TYPES,
    hint: 'The emulsion profile whose spectral sensitivity, dye matrix and print curve shape the frame.' },
  { id: 'colorDensity', group: 'color', label: 'Color density', term: 'subtractive film density', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Real film deepens rich colors rather than glowing neon: darkens saturated hues proportionally while leaving grays and skin natural.',
    words: (v) => (v > 0.5 ? 'deep rich subtractive film color density, photochemical print saturation' : 'rich photochemical color density') },
  { id: 'exposure', group: 'color', label: 'Exposure', term: 'exposure · stops', min: -1, max: 1, step: 0.01, def: 0,
    hint: 'Overall brightness, about one stop either way.',
    words: (v) => (v > 0 ? 'overexposed, bright' : 'underexposed, dim') },
  { id: 'contrast', group: 'color', label: 'Contrast', term: 'contrast · tonal range', min: -1, max: 1, step: 0.01, def: 0,
    hint: 'Negative flattens the picture toward a faded print; positive deepens blacks and pushes whites.',
    words: (v) => (v > 0 ? 'high contrast, punchy' : 'low contrast, flat, muted tonal range') },
  { id: 'fade', group: 'color', label: 'Fade', term: 'lifted blacks · faded print', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Raises the blacks to a milky gray and holds back the whites, the way an old print or an expired stock looks.',
    words: (v) => (v > 0.5 ? 'faded print, washed-out lifted blacks, matte' : 'slightly faded, lifted blacks') },
  { id: 'saturation', group: 'color', label: 'Saturation', term: 'saturation · chroma', min: -1, max: 1, step: 0.01, def: 0,
    hint: 'Negative drains color toward monochrome; positive pushes it toward slide film.',
    words: (v) => (v > 0.3 ? 'richly saturated colors, slide film' : v > 0 ? 'slightly boosted color' : v < -0.6 ? 'nearly monochrome, desaturated' : 'muted desaturated colors') },
  { id: 'warmth', group: 'color', label: 'Warmth', term: 'color temperature · white balance', min: -1, max: 1, step: 0.01, def: 0,
    hint: 'Blue to amber. Tungsten light under daylight balance reads warm; the reverse reads cold.',
    words: (v) => (v > 0 ? 'warm amber tungsten color temperature' : 'cool blue color temperature') },
  { id: 'tint', group: 'color', label: 'Tint', term: 'green–magenta tint', min: -1, max: 1, step: 0.01, def: 0,
    hint: 'The other white-balance axis. Green reads as fluorescent tubes or expired film; magenta as a faded Polaroid.',
    words: (v) => (v > 0 ? 'magenta tint' : 'green tint, fluorescent cast') },
  { id: 'shoulder', group: 'color', label: 'Highlight shoulder', term: 'film highlight roll-off', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Compresses bright tones smoothly while keeping their differences. Cannot recover clipped detail.',
    words: () => 'gentle photographic highlight roll-off' },
  { id: 'toe', group: 'color', label: 'Shadow toe', term: 'film shadow response', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Deepens low tones progressively while holding the black point; leaves midtones alone.',
    words: () => 'grounded photographic shadows' },
  { id: 'crossover', group: 'color', label: 'Film color response', term: 'dye crossover · print stock', min: -1, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Film dyes respond differently through the tonal range. Positive gives cyan-green shadows and warm amber highlights like a cinema print; negative cools the highlights and warms the shadows like expired stock.',
    words: (v) => (v > 0 ? 'cinema print film color, teal-green shadows and warm amber highlights' : 'expired film color shift, warm shadows and cool highlights') },
  { id: 'highlightChroma', group: 'color', label: 'Highlight color restraint', term: 'negative highlight chroma', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'Gently reduces saturation as tones approach white, preserving color in the shadows.',
    words: () => 'restrained highlight color' },
  { id: 'cast', group: 'color', label: 'Color cast', term: 'color cast · wash', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'A single color laid over everything, like shooting through a tinted window or under a sodium lamp.',
    words: () => 'overall color cast' },
  { id: 'castColor', group: 'color', label: 'Cast color', term: 'cast hue', type: 'color', def: '#b9c04a',
    hint: 'Yellow-green is the classic expired-film and fluorescent cast.' },
  { id: 'splitTone', group: 'color', label: 'Split tone', term: 'split toning · shadows/highlights', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Tints shadows one color and highlights another. Teal shadows with orange highlights is the cinema cliché for a reason.',
    words: () => 'split-toned, colored shadows and highlights' },
  { id: 'shadowColor', group: 'color', label: 'Shadow tone', term: 'shadow tint', type: 'color', def: '#1f4a46', hint: 'The color the darkest areas lean toward.' },
  { id: 'highlightColor', group: 'color', label: 'Highlight tone', term: 'highlight tint', type: 'color', def: '#ffb067', hint: 'The color the brightest areas lean toward.' },

  { id: 'grain', group: 'texture', label: 'Grain', term: 'film grain · ISO noise', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'The texture of fast film or a pushed stock. Strongest in the midtones, almost absent in pure black and white.',
    words: (v) => (v > 0.6 ? 'heavy film grain, high ISO, pushed film stock' : v > 0.3 ? 'visible film grain' : 'fine film grain') },
  { id: 'grainSize', group: 'texture', label: 'Grain size', term: 'grain structure · gauge', min: 0, max: 1, step: 0.01, def: 0.35, modifier: 'grain',
    hint: 'Fine grain reads as 35mm; coarse grain reads as Super 8 or a blown-up print.',
    words: (v) => (v > 0.6 ? 'coarse Super 8 grain' : v > 0.3 ? '16mm grain' : 'fine 35mm grain') },
  { id: 'grainRoughness', group: 'texture', label: 'Grain clumping', term: 'silver halide clumps', min: 0, max: 1, step: 0.01, def: 0.45, modifier: 'grain', since: 3,
    hint: 'Blends multi-scale organic dye clouds and emulsion softness over crisp micro-grain, strongest on 16mm and Super 8.' },
  { id: 'grainHighlights', group: 'texture', label: 'Highlight & shadow restraint', term: 'emulsion grain curve', min: 0, max: 1, step: 0.01, def: 0.35, modifier: 'grain', since: 3,
    hint: 'Concentrates grain in the midtones while letting deep shadows and specular highlights taper clean like real silver halide.' },
  { id: 'grainColor', group: 'texture', label: 'Color grain', term: 'chroma noise', type: 'toggle', def: false,
    hint: 'Monochrome grain is film. Colored speckle is a sensor at high ISO or a Polaroid emulsion.' },
  { id: 'dust', group: 'texture', label: 'Film dust', term: 'dust specks · emulsion dirt', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Sparse positive white and dark emulsion dust flecks shifting frame to frame.',
    words: (v) => (v > 0.4 ? 'visible archival film dust specks and emulsion flecks' : 'subtle organic film dust flecks') },
  { id: 'scratches', group: 'texture', label: 'Film scratches', term: 'projector hairlines · damage', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Intermittent vertical transport scratches that weave gently across runs of frames like celluloid in a projector gate.',
    words: (v) => (v > 0.4 ? 'worn celluloid vertical projector scratches and film damage' : 'faint vertical archival film scratches') },
  { id: 'tracking', group: 'texture', label: 'Tracking', term: 'head-switching noise · dropouts', min: 0, max: 1, step: 0.01, def: 0, since: 2,
    hint: 'The torn strip along the bottom of a VHS frame and the odd white dropout streak where the tape lost its oxide.',
    words: () => 'VHS head-switching noise at the bottom of frame, tape dropouts' },
  { id: 'tapeNoise', group: 'texture', label: 'Tape noise', term: 'tape bands · tracking noise', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Faint horizontal bands of brightness noise, the texture of a worn videotape.',
    words: () => 'VHS tape noise, horizontal tracking bands' },

  { id: 'vignette', group: 'frame', label: 'Vignette', term: 'vignette · lens falloff', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'The corners darken, as a wide-open vintage lens or a lens hood does.',
    words: (v) => (v > 0.5 ? 'heavy vignette, dark corners' : 'soft vignette') },
  { id: 'gateBorder', group: 'frame', label: 'Film gate', term: 'overscan · aperture matte', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Rounded projector gate matte around the frame (with a Super 8 left-edge sprocket window when Super 8 gate is selected).',
    words: () => 'scanned film gate overscan border with rounded aperture corners' },
  { id: 'gateFormat', group: 'frame', label: 'Gate gauge', type: 'select', modifier: 'gateBorder', def: 'super8', since: 3,
    options: FILM_LOOK_GATE_FORMATS,
    hint: 'Super 8 adds a wider left film margin with a sprocket perforation; 16mm and 35mm frame clean rounded projector apertures.' },
  { id: 'leak', group: 'frame', label: 'Light leak', term: 'light leak · fogging', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Light sneaking into the camera body fogs one side of the frame; on video it drifts slowly.',
    words: () => 'light leak, fogged edge of frame' },
  { id: 'leakColor', group: 'frame', label: 'Leak color', term: 'leak hue', type: 'color', def: '#ff7a2a', hint: 'Real leaks are orange-red, from light through the film base.' },
  { id: 'phosphorMask', group: 'display', label: 'Phosphor mask', term: 'CRT phosphor pattern', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Makes the repeating red, green and blue phosphors visible on the screen.',
    words: () => 'visible RGB phosphor mask, CRT display' },
  { id: 'maskType', group: 'display', label: 'Mask type', type: 'select', modifier: 'phosphorMask', def: 'dot',
    options: [{ id: 'aperture-grille', label: 'Aperture grille' }, { id: 'slot', label: 'Slot' }, { id: 'dot', label: 'Dot' }] },
  { id: 'maskScale', group: 'display', label: 'Phosphor pitch', min: 3, max: 48, step: 1, def: 12, unit: 'px', modifier: 'phosphorMask',
    hint: 'Width of one RGB repeat in pixels at 1080p. Other sizes scale with picture height.' },
  { id: 'scanlines', group: 'display', label: 'Scanlines', term: 'raster lines', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Darkens the gaps between horizontal raster lines.', words: () => 'horizontal CRT scanlines' },
  { id: 'scanPitch', group: 'display', label: 'Scanline pitch', min: 2, max: 32, step: 1, def: 4, unit: 'px', modifier: 'scanlines', sparse: true,
    hint: 'Distance between scanlines at 1080p. A larger pitch makes the horizontal bands coarser.' },
  { id: 'glow', group: 'display', label: 'Phosphor glow', term: 'highlight bloom', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Bleeds light from bright phosphors into nearby pixels while holding the black level.',
    words: () => 'bright phosphor highlights with soft bloom' },
  { id: 'curvature', group: 'display', label: 'Screen curvature', term: 'barrel distortion', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Bows the raster outward across the face of a curved tube.', words: () => 'curved CRT glass, barrel distortion' },
  { id: 'screenTint', group: 'display', label: 'Screen tint', term: 'phosphor tint', type: 'color', def: '#ffffff',
    hint: 'Tints the light coming from the screen. White leaves its color unchanged.' },
  { id: 'tubeAperture', group: 'display', label: '4:3 tube aperture', term: 'black surround', min: 0, max: 1, step: 0.01, def: 0, sparse: true,
    hint: 'Darkens the area outside a rounded 4:3 window. At 100% the picture is cropped to the center of the frame. Keep faces and text inside the window.',
    words: () => 'rounded 4:3 CRT picture with a black surround' },

  // Off unless asked for: no preset turns it on, since a wobbling frame reads as camera shake.
  { id: 'weave', group: 'motion', label: 'Frame shake', term: 'gate weave · frame jitter', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Gate weave: the frame jitters a few pixels, as film shuffling through a projector gate does. Stills ignore it.',
    words: () => 'projected film gate weave, slight frame jitter' },
  // Rates only reshape time: every value is a function of the song frame, so a
  // slower or faster drift never moves a shot or the audio. 1 is the original speed.
  { id: 'weaveRate', group: 'motion', label: 'Shake speed', term: 'weave rate', min: 0.25, max: 3, step: 0.05, def: 1, modifier: 'weave',
    hint: 'How fast the frame drifts. Slow reads as a loose home projector; fast as a hand-cranked camera.' },
  { id: 'flicker', group: 'motion', label: 'Flicker', term: 'projector flicker · exposure flicker', min: 0, max: 1, step: 0.01, def: 0,
    hint: 'Frame-to-frame brightness wobble of a projector or a hand-cranked camera. Stills ignore it.',
    words: () => 'flickering projector exposure' },
  { id: 'flickerRate', group: 'motion', label: 'Flicker speed', term: 'flicker rate', min: 0.1, max: 1, step: 0.05, def: 1, modifier: 'flicker',
    hint: 'How often the exposure changes. Full speed changes every frame; lower glides between changes like a slow projector lamp.' },
  { id: 'breath', group: 'motion', label: 'Film breath', term: 'emulsion drift · organic exposure & color', min: 0, max: 1, step: 0.01, def: 0, since: 3,
    hint: 'Slow organic breathing in exposure, contrast and color balance across frames, like real photochemical bath variation.',
    words: () => 'subtle organic film breath across frames' },
]);

// Presets list only deviations from the defaults. Leave existing v1/v2 recipes
// byte-for-byte identical so renders of saved looks stay reproducible.
export const FILM_LOOK_PRESETS = Object.freeze([
  { id: 'none', label: 'Clean', summary: 'No finishing; the picture as rendered.', values: {} },

  // ---- 35mm Film Stocks & Cinema Print (v3) ----
  { id: 'kodak-vision3-50d', category: 'stock-35mm', gauge: '35mm', label: 'Kodak Vision3 50D',
    summary: 'Fine daylight 35mm cinema negative (5203): clean neutral-warm skin, crisp skies, smooth highlight bloom and ultra-fine grain.',
    values: { version: 3, filmStock: 0.9, stockType: 'vision3-50d', colorDensity: 0.28, shoulder: 0.22, toe: 0.08, highlightChroma: 0.25, bloom: 0.16, bloomThreshold: 0.78, bloomSpread: 0.35, halation: 0.14, halationThreshold: 0.78, halationSpread: 0.25, halationColor: '#ff4818', grain: 0.16, grainSize: 0.14, grainRoughness: 0.22, grainHighlights: 0.55, vignette: 0.08 } },
  { id: 'kodak-vision3-250d', category: 'stock-35mm', gauge: '35mm', label: 'Kodak Vision3 250D',
    summary: 'Cinema daylight workhorse (5207): warm golden midtones, rich subtractive color density, gentle highlight bloom, subtle halation and organic 35mm grain.',
    values: { version: 3, filmStock: 0.95, stockType: 'vision3-250d', colorDensity: 0.36, shoulder: 0.25, toe: 0.12, highlightChroma: 0.28, bloom: 0.22, bloomThreshold: 0.74, bloomSpread: 0.42, halation: 0.24, halationThreshold: 0.74, halationSpread: 0.32, halationColor: '#ff4518', filmResolution: 0.12, grain: 0.24, grainSize: 0.22, grainRoughness: 0.35, grainHighlights: 0.5, vignette: 0.14, breath: 0.12 } },
  { id: 'kodak-vision3-500t', category: 'stock-35mm', gauge: '35mm', label: 'Kodak Vision3 500T',
    summary: 'Tungsten cinema negative (5219): cool cyan-leaning shadows, warm practical highlights, pronounced red-orange halation and tactile 35mm grain.',
    values: { version: 3, filmStock: 0.95, stockType: 'vision3-500t', colorDensity: 0.38, shoulder: 0.28, toe: 0.14, highlightChroma: 0.22, warmth: -0.06, bloom: 0.28, bloomThreshold: 0.7, bloomSpread: 0.48, halation: 0.44, halationThreshold: 0.68, halationSpread: 0.44, halationColor: '#ff3b14', filmResolution: 0.16, grain: 0.32, grainSize: 0.28, grainRoughness: 0.42, grainHighlights: 0.45, vignette: 0.18, breath: 0.16 } },
  { id: 'kodak-2383-print', category: 'stock-35mm', gauge: '35mm', label: 'Kodak 2383 Print',
    summary: 'Theatrical cinema print stock: sculpted contrast, teal-cyan shadows, warm amber highlights, deep subtractive color density and restrained highlight bloom.',
    values: { version: 3, filmStock: 1, stockType: 'kodak-2383', colorDensity: 0.48, contrast: 0.08, shoulder: 0.25, toe: 0.18, highlightChroma: 0.2, bloom: 0.22, bloomThreshold: 0.76, bloomSpread: 0.4, halation: 0.26, halationThreshold: 0.76, halationSpread: 0.35, halationColor: '#ff4214', grain: 0.2, grainSize: 0.18, grainRoughness: 0.3, grainHighlights: 0.55, vignette: 0.2 } },
  { id: 'kodak-portra-400', category: 'stock-35mm', gauge: '35mm', label: 'Kodak Portra 400',
    summary: 'Warm portrait negative: flattering golden skin tones, soft sage greens, creamy highlight bloom, pastel roll-off and fine grain.',
    values: { version: 3, filmStock: 0.92, stockType: 'portra-400', colorDensity: 0.24, fade: 0.08, warmth: 0.08, shoulder: 0.35, highlightChroma: 0.36, bloom: 0.24, bloomThreshold: 0.72, bloomSpread: 0.45, halation: 0.15, halationThreshold: 0.76, halationSpread: 0.28, grain: 0.22, grainSize: 0.2, grainRoughness: 0.3, grainHighlights: 0.58, vignette: 0.12 } },
  { id: 'kodak-kodachrome-64', category: 'stock-35mm', gauge: '35mm', label: 'Kodachrome 64',
    summary: 'Archival color reversal slide: rich crimson reds, amber yellows, slate-cyan skies, dense contrast and subtle golden bloom.',
    values: { version: 3, filmStock: 0.95, stockType: 'kodachrome-64', colorDensity: 0.52, contrast: 0.06, warmth: 0.06, shoulder: 0.18, toe: 0.16, bloom: 0.18, bloomThreshold: 0.76, bloomSpread: 0.35, halation: 0.18, halationThreshold: 0.74, halationSpread: 0.28, grain: 0.24, grainSize: 0.2, grainRoughness: 0.32, grainHighlights: 0.52, vignette: 0.22, dust: 0.12 } },
  { id: 'cinestill-800t', category: 'stock-35mm', gauge: '35mm', label: 'CineStill 800T',
    summary: 'Remjet-removed tungsten stock: signature intense crimson-orange halation around every light, dreamy bloom, cool shadows and night contrast.',
    values: { version: 3, filmStock: 0.9, stockType: 'vision3-500t', colorDensity: 0.34, warmth: -0.1, contrast: 0.06, shoulder: 0.24, toe: 0.16, bloom: 0.34, bloomThreshold: 0.66, bloomSpread: 0.52, halation: 0.78, halationThreshold: 0.6, halationSpread: 0.62, halationColor: '#ff2e12', filmResolution: 0.16, grain: 0.36, grainSize: 0.3, grainRoughness: 0.44, grainHighlights: 0.42, vignette: 0.22 } },
  { id: 'fuji-eterna-250d', category: 'stock-35mm', gauge: '35mm', label: 'Fujifilm Eterna 250D',
    summary: 'Japanese cinema negative (8563): cool emerald-green shadows, delicate pastel skin tones, soft highlight bloom and silky low-contrast roll-off.',
    values: { version: 3, filmStock: 0.95, stockType: 'fuji-eterna', colorDensity: 0.26, fade: 0.08, contrast: -0.04, tint: -0.04, shoulder: 0.32, highlightChroma: 0.32, bloom: 0.26, bloomThreshold: 0.72, bloomSpread: 0.46, halation: 0.18, halationThreshold: 0.74, halationSpread: 0.3, grain: 0.22, grainSize: 0.2, grainRoughness: 0.32, grainHighlights: 0.55, vignette: 0.14 } },
  { id: 'kodak-double-x', category: 'stock-35mm', gauge: '35mm', label: 'Eastman Double-X',
    summary: 'Classic 35mm cinema monochrome negative (5222): panchromatic tonal separation, velvety midtones, soft highlight bloom and classic silver grain.',
    values: { version: 3, filmStock: 1, stockType: 'double-x-bw', contrast: 0.08, fade: 0.06, shoulder: 0.25, toe: 0.14, bloom: 0.26, bloomThreshold: 0.72, bloomSpread: 0.42, filmResolution: 0.14, grain: 0.36, grainSize: 0.28, grainRoughness: 0.42, grainHighlights: 0.48, vignette: 0.2 } },

  // ---- 16mm Cameras & Stocks (v3) ----
  { id: 'kodak-16mm-250d', category: 'camera-16mm', gauge: '16mm', label: '16mm Vision3 250D',
    summary: 'Arriflex SR3 / Bolex 16mm daylight (7207): tactile clumped grain, soft 16mm optical resolution, warm bloom, halation, film breath and 16mm gate.',
    values: { version: 3, filmStock: 0.92, stockType: 'vision3-250d', colorDensity: 0.36, shoulder: 0.24, toe: 0.14, highlightChroma: 0.24, filmResolution: 0.38, edgeSoftness: 0.24, bloom: 0.28, bloomThreshold: 0.7, bloomSpread: 0.48, halation: 0.34, halationThreshold: 0.68, halationSpread: 0.42, halationColor: '#ff4214', grain: 0.46, grainSize: 0.46, grainRoughness: 0.58, grainHighlights: 0.42, dust: 0.16, vignette: 0.26, gateBorder: 0.7, gateFormat: '16mm', breath: 0.28 } },
  { id: 'kodak-16mm-500t', category: 'camera-16mm', gauge: '16mm', label: '16mm Vision3 500T',
    summary: 'Indie night 16mm (7219): expressive coarse silver grain, strong red-orange halation around practicals, cool shadows, subtle dust and film breath.',
    values: { version: 3, filmStock: 0.95, stockType: 'vision3-500t', colorDensity: 0.38, warmth: -0.05, fade: 0.08, filmResolution: 0.42, edgeSoftness: 0.3, bloom: 0.34, bloomThreshold: 0.66, bloomSpread: 0.54, halation: 0.56, halationThreshold: 0.62, halationSpread: 0.54, halationColor: '#ff3612', grain: 0.56, grainSize: 0.52, grainRoughness: 0.64, grainHighlights: 0.38, dust: 0.22, scratches: 0.12, vignette: 0.3, gateBorder: 0.75, gateFormat: '16mm', breath: 0.34 } },
  { id: 'kodak-16mm-ektachrome', category: 'camera-16mm', gauge: '16mm', label: '16mm Ektachrome 100D',
    summary: 'Vivid 16mm color reversal (7294): snappy slide contrast, vibrant blues and reds, crisp highlights, organic 16mm grain and subtle gate framing.',
    values: { version: 3, filmStock: 0.95, stockType: 'ektachrome-100d', colorDensity: 0.44, saturation: 0.08, contrast: 0.06, filmResolution: 0.32, edgeSoftness: 0.2, bloom: 0.24, bloomThreshold: 0.74, bloomSpread: 0.4, halation: 0.26, halationThreshold: 0.72, halationSpread: 0.36, grain: 0.42, grainSize: 0.42, grainRoughness: 0.52, grainHighlights: 0.46, dust: 0.14, vignette: 0.24, gateBorder: 0.65, gateFormat: '16mm', breath: 0.24 } },
  { id: 'kodak-16mm-double-x', category: 'camera-16mm', gauge: '16mm', label: '16mm Double-X B&W',
    summary: 'Documentary 16mm monochrome (7222): expressive clumped silver grain, rich spectral contrast, soft highlight bloom, subtle dust and scratches.',
    values: { version: 3, filmStock: 1, stockType: 'double-x-bw', contrast: 0.1, fade: 0.08, filmResolution: 0.36, edgeSoftness: 0.24, bloom: 0.3, bloomThreshold: 0.7, bloomSpread: 0.46, grain: 0.54, grainSize: 0.5, grainRoughness: 0.62, grainHighlights: 0.4, dust: 0.24, scratches: 0.16, vignette: 0.32, gateBorder: 0.75, gateFormat: '16mm', breath: 0.3 } },

  // ---- Super 8 Cameras & Stocks (v3) ----
  { id: 'super8-vision3-50d', category: 'camera-super8', gauge: 'Super 8', label: 'Super 8 Vision3 50D',
    summary: 'Sunlit Kodak Super 8 (Canon 814): warm golden daylight negative, coarse clumped 8mm grain, soft vintage lens bloom, film breath and Super 8 sprocket gate.',
    values: { version: 3, filmStock: 0.9, stockType: 'vision3-50d', colorDensity: 0.34, warmth: 0.14, fade: 0.12, filmResolution: 0.68, edgeSoftness: 0.48, chroma: 0.12, bloom: 0.34, bloomThreshold: 0.66, bloomSpread: 0.52, halation: 0.38, halationThreshold: 0.66, halationSpread: 0.48, halationColor: '#ff4a18', grain: 0.64, grainSize: 0.72, grainRoughness: 0.78, grainHighlights: 0.35, dust: 0.26, scratches: 0.14, vignette: 0.36, gateBorder: 0.9, gateFormat: 'super8', breath: 0.42, flicker: 0.14, flickerRate: 0.55 } },
  { id: 'super8-vision3-500t', category: 'camera-super8', gauge: 'Super 8', label: 'Super 8 Vision3 500T',
    summary: 'Moody handheld Super 8 night stock: heavy clumped 8mm grain, blazing crimson-orange halation, warm bloom, dust, scratches, breath and Super 8 sprocket gate.',
    values: { version: 3, filmStock: 0.95, stockType: 'vision3-500t', colorDensity: 0.38, fade: 0.14, filmResolution: 0.76, edgeSoftness: 0.55, chroma: 0.15, bloom: 0.4, bloomThreshold: 0.62, bloomSpread: 0.58, halation: 0.62, halationThreshold: 0.58, halationSpread: 0.58, halationColor: '#ff3612', grain: 0.76, grainSize: 0.78, grainRoughness: 0.85, grainHighlights: 0.32, dust: 0.34, scratches: 0.24, vignette: 0.42, gateBorder: 0.95, gateFormat: 'super8', breath: 0.5, flicker: 0.18, flickerRate: 0.6 } },
  { id: 'super8-ektachrome-100d', category: 'camera-super8', gauge: 'Super 8', label: 'Super 8 Ektachrome 100D',
    summary: 'Nostalgic 70s Super 8 color reversal: vivid saturated slide color, punchy warm highlights, coarse 8mm grain, lens fall-off, dust and Super 8 sprocket gate.',
    values: { version: 3, filmStock: 0.95, stockType: 'ektachrome-100d', colorDensity: 0.46, warmth: 0.12, saturation: 0.1, fade: 0.1, filmResolution: 0.64, edgeSoftness: 0.46, chroma: 0.12, bloom: 0.3, bloomThreshold: 0.68, bloomSpread: 0.48, halation: 0.32, halationThreshold: 0.68, halationSpread: 0.42, grain: 0.62, grainSize: 0.7, grainRoughness: 0.74, grainHighlights: 0.36, dust: 0.28, scratches: 0.16, vignette: 0.38, leak: 0.14, gateBorder: 0.9, gateFormat: 'super8', breath: 0.44, flicker: 0.16, flickerRate: 0.55 } },
  { id: 'super8-trix', category: 'camera-super8', gauge: 'Super 8', label: 'Super 8 Tri-X B&W',
    summary: 'High-contrast Kodak Tri-X 7266 Super 8 reversal: inky blacks, luminous skin, gritty coarse silver grain, archival dust & scratches, breath and Super 8 sprocket gate.',
    values: { version: 3, filmStock: 1, stockType: 'trix-bw', contrast: 0.14, fade: 0.1, filmResolution: 0.7, edgeSoftness: 0.5, bloom: 0.36, bloomThreshold: 0.64, bloomSpread: 0.5, grain: 0.74, grainSize: 0.76, grainRoughness: 0.82, grainHighlights: 0.32, dust: 0.36, scratches: 0.28, vignette: 0.44, gateBorder: 0.95, gateFormat: 'super8', breath: 0.46, flicker: 0.18, flickerRate: 0.6 } },

  // ---- Analog & Stylized ----
  { id: 'neon-rain', category: 'analog', label: 'Neon rain 80s', summary: 'Yellow-green cast, red-orange halation, missed focus, heavy grain, crushed shadows, faded contrast.',
    values: { defocus: 0.3, diffusion: 0.25, halation: 0.8, chroma: 0.25, bleed: 0.35, contrast: -0.2, fade: 0.3, saturation: 0.15, warmth: 0.2, tint: -0.15, cast: 0.2, castColor: '#b9c04a', splitTone: 0.35, shadowColor: '#163a2e', highlightColor: '#ffa060', grain: 0.6, grainSize: 0.45, vignette: 0.35 } },
  { id: 'cinematic-analog', category: 'analog', label: 'Cinematic analog', summary: 'Warm amber skin, teal-green shadows, wide halation round the lights, soft grain and a vintage lens falling off at the edges.',
    values: { version: 2, defocus: 0.06, diffusion: 0.18, halation: 0.55, halationSpread: 0.55, edgeSoftness: 0.55, crossover: 0.85, toe: 0.35, shoulder: 0.6, highlightChroma: 0.2, fade: 0.12, contrast: 0.08, saturation: 0.12, warmth: 0.22, tint: -0.12, splitTone: 0.28, shadowColor: '#1d4a44', highlightColor: '#ffb067', grain: 0.38, grainSize: 0.3, vignette: 0.35 } },
  { id: 'tungsten-night', category: 'analog', label: 'Tungsten night', summary: 'Night film balanced for lamps: red halos round every light, cool shadows, visible grain.',
    values: { version: 2, diffusion: 0.1, halation: 0.75, halationSpread: 0.35, halationColor: '#ff3a1a', crossover: 0.5, toe: 0.3, shoulder: 0.5, fade: 0.08, saturation: 0.08, warmth: -0.12, tint: -0.04, splitTone: 0.2, shadowColor: '#12404a', highlightColor: '#ffb067', grain: 0.35, grainSize: 0.32, vignette: 0.2 } },
  { id: 'pastel-portrait', category: 'analog', label: 'Pastel portrait', summary: 'Portrait negative: soft highlights, gentle warm skin, quiet pastel color and fine grain.',
    values: { version: 2, diffusion: 0.12, halation: 0.12, crossover: 0.25, shoulder: 0.7, toe: 0.1, highlightChroma: 0.35, fade: 0.15, contrast: -0.08, saturation: -0.08, warmth: 0.12, tint: 0.05, grain: 0.2, grainSize: 0.2, vignette: 0.12 } },
  { id: 'polaroid', category: 'analog', label: 'Polaroid', summary: 'Instant film: creamy highlights, cyan-leaning shadows, soft corners and a warm leak fogging the edge.',
    values: { version: 2, defocus: 0.12, diffusion: 0.2, halation: 0.2, halationSpread: 0.4, edgeSoftness: 0.3, crossover: 0.5, toe: 0.3, shoulder: 0.5, highlightChroma: 0.3, contrast: 0.12, fade: 0.15, warmth: 0.2, tint: 0.08, grain: 0.25, grainSize: 0.3, grainColor: true, vignette: 0.4, leak: 0.7 } },
  { id: 'vhs', category: 'analog', label: 'VHS', summary: 'Sideways smear and color bleed, a torn tracking strip along the bottom, dropouts and faint chroma noise.',
    values: { version: 2, smear: 0.6, bleed: 0.65, chroma: 0.15, diffusion: 0.15, contrast: -0.05, fade: 0.12, saturation: 0.05, tint: 0.06, grain: 0.12, grainSize: 0.15, grainColor: true, tracking: 0.3, tapeNoise: 0.08, vignette: 0.1 } },
  { id: 'crt', category: 'analog', label: 'CRT', summary: 'Curved tube display with an RGB dot mask, scanlines and phosphor bloom.',
    values: { phosphorMask: 0.55, maskType: 'dot', maskScale: 12, scanlines: 0.3, glow: 0.65, curvature: 0.5, screenTint: '#eaf3ff' } },
  { id: 'crt-daylight', category: 'analog', label: 'CRT · Daylight tape',
    summary: 'Cool, bright home video with a fine dot mask, soft color edges and a trace of tape noise.',
    values: { version: 3, exposure: 0.18, contrast: 0.12, fade: 0.16, warmth: -0.3, saturation: -0.1, shoulder: 0.2, smear: 0.14, bleed: 0.18, tapeNoise: 0.1, vignette: 0.15,
      phosphorMask: 0.12, maskType: 'dot', maskScale: 4, scanlines: 0.16, scanPitch: 5, curvature: 0.15, screenTint: '#cbf0ff' } },
  { id: 'crt-midnight', category: 'analog', label: 'CRT · Midnight blue',
    summary: 'Deep blacks and soft cobalt silhouettes. Blue highlights glow through a slot mask.',
    values: { version: 3, contrast: 0.38, toe: 0.4, saturation: -0.78, cast: 0.9, castColor: '#003fff', smear: 0.42, vignette: 0.38,
      phosphorMask: 0.18, maskType: 'slot', maskScale: 6, scanlines: 0.3, glow: 0.8, curvature: 0.2, screenTint: '#46aaff' } },
  { id: 'crt-tungsten', category: 'analog', label: 'CRT · Tungsten relay',
    summary: 'Muted amber lamps and a green fluorescent cast seen through a fine grille on a worn tape.',
    values: { version: 3, contrast: 0.12, warmth: 0.28, tint: -0.42, saturation: -0.38, cast: 0.46, castColor: '#84a51a', smear: 0.23, tapeNoise: 0.16, tracking: 0.12, vignette: 0.26,
      phosphorMask: 0.16, maskType: 'aperture-grille', maskScale: 5, scanlines: 0.28, curvature: 0.16, screenTint: '#f2ffde' } },
  { id: 'crt-ice', category: 'analog', label: 'CRT · Ice monitor',
    summary: 'A high-contrast monochrome monitor with icy cyan highlights and a coarse, visible raster.',
    values: { version: 3, exposure: 0.42, contrast: 0.42, saturation: -1, cast: 0.92, castColor: '#00bcff', smear: 0.2,
      phosphorMask: 0.14, maskType: 'slot', maskScale: 9, scanlines: 0.37, scanPitch: 9, glow: 0.72, curvature: 0.23, screenTint: '#b8faff' } },
  { id: 'crt-cherry', category: 'analog', label: 'CRT · Cherry neon',
    summary: 'Red practical lights against blue shadows, with sideways color bleed and narrow grille stripes.',
    values: { version: 3, exposure: 0.14, contrast: 0.23, saturation: 0.38, tint: 0.16, crossover: 0.56, splitTone: 0.72, shadowColor: '#1326ee', highlightColor: '#ff243c', bleed: 0.28, vignette: 0.29,
      phosphorMask: 0.15, maskType: 'aperture-grille', maskScale: 4, scanlines: 0.24, curvature: 0.16, screenTint: '#ffdbff' } },
  { id: 'super8', category: 'camera-super8', gauge: 'Super 8', label: 'Super 8', summary: 'Coarse grain, warm faded color and projector flicker.',
    values: { defocus: 0.15, halation: 0.35, contrast: -0.1, fade: 0.25, saturation: 0.1, warmth: 0.35, grain: 0.75, grainSize: 0.7, vignette: 0.5, leak: 0.2, flicker: 0.4 } },
  // Restrained on purpose: a breathing flicker, never a strobe.
  { id: 'home-movie', category: 'camera-super8', gauge: 'Super 8', label: 'Home movie', summary: 'Old family film, gently: a soft breathing flicker, warm faded color, coarse grain and a faint leak.',
    values: { defocus: 0.08, halation: 0.15, contrast: -0.06, fade: 0.22, saturation: -0.05, warmth: 0.25, grain: 0.4, grainSize: 0.6, vignette: 0.3, leak: 0.12, flicker: 0.15, flickerRate: 0.5 } },
  { id: '16mm', category: 'camera-16mm', gauge: '16mm', label: '16mm', summary: 'Documentary film: visible grain, honest color, a gentle vignette.',
    values: { halation: 0.25, contrast: 0.05, fade: 0.1, saturation: -0.05, grain: 0.45, grainSize: 0.4, vignette: 0.25 } },
  { id: 'soft-analog', category: 'analog', label: 'Soft analog', summary: 'A light hand: a little diffusion, fine grain, a touch of warmth.',
    values: { defocus: 0.1, diffusion: 0.2, halation: 0.15, fade: 0.1, warmth: 0.1, grain: 0.25, grainSize: 0.3, vignette: 0.15 } },
  { id: 'teal-orange', category: 'analog', label: 'Teal & orange', summary: 'Modern cinema grade: teal shadows, orange skin, clean and contrasty.',
    values: { contrast: 0.15, saturation: 0.1, splitTone: 0.6, shadowColor: '#0f5a63', highlightColor: '#ff9a4a', grain: 0.12, grainSize: 0.2, vignette: 0.2 } },
  { id: 'newsprint', category: 'analog', label: 'Monochrome', summary: 'Black and white with grain and a fade, like pushed Tri-X.',
    values: { contrast: 0.2, fade: 0.15, saturation: -1, grain: 0.55, grainSize: 0.45, vignette: 0.3 } },
  { id: 'natural-35mm', category: 'stock-35mm', gauge: '35mm', label: 'Natural 35mm', summary: 'Original photographic recipe: gentle highlights, grounded shadows, fine grain and restrained local glow.',
    values: { version: 2, shoulder: 0.5, toe: 0.2, highlightChroma: 0.35, saturation: -0.04, warmth: 0.03, halation: 0.1, grain: 0.18, grainSize: 0.15, vignette: 0.06 } },
  { id: 'warm-negative', category: 'stock-35mm', gauge: '35mm', label: 'Warm consumer negative', summary: 'Original warm photographic recipe with soft highlights and a little more grain.',
    values: { version: 2, shoulder: 0.6, toe: 0.15, highlightChroma: 0.45, warmth: 0.18, saturation: -0.03, halation: 0.13, grain: 0.24, grainSize: 0.22, vignette: 0.1 } },
  { id: 'cinema-negative', category: 'stock-35mm', gauge: '35mm', label: 'Restrained cinema negative', summary: 'Original cinema recipe: deeper shadows, controlled highlights and quiet color.',
    values: { version: 2, shoulder: 0.65, toe: 0.45, highlightChroma: 0.4, saturation: -0.08, warmth: -0.02, halation: 0.08, grain: 0.15, grainSize: 0.13, vignette: 0.08 } },
]);

export const FILM_LOOK_PRESET_IDS = Object.freeze(FILM_LOOK_PRESETS.map((preset) => preset.id));

const HEX = /^#[0-9a-f]{6}$/i;
const clampNumber = (value, control) => Math.min(control.max, Math.max(control.min, Math.round(value / control.step) * control.step));

/** The normalized look a preset id names. */
export function filmLookPreset(id) {
  const preset = FILM_LOOK_PRESETS.find((entry) => entry.id === id) || FILM_LOOK_PRESETS[0];
  return normalizeFilmLook({ preset: preset.id, ...preset.values });
}

/**
 * A bounded look from any input: unknown keys dropped, numbers
 * clamped to their control's range, colors as `#rrggbb`, and choices validated.
 * Returns null for a non-object (a project without a look).
 */
export function normalizeFilmLook(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.version !== undefined && input.version !== 1 && input.version !== 2 && input.version !== 3) return null;
  const hasSince = (ver) => FILM_LOOK_CONTROLS.some((c) => {
    if (c.since !== ver || input[c.id] === undefined) return false;
    if (c.type === 'select' || c.type === 'color' || c.type === 'toggle') return input[c.id] !== c.def;
    return Number.isFinite(input[c.id]) && Math.abs(input[c.id] - c.def) > 1e-9;
  });
  const version = input.version === 3 || hasSince(3) ? 3
    : input.version === 2 || hasSince(2) ? 2 : FILM_LOOK_VERSION;
  const look = { version, preset: FILM_LOOK_PRESET_IDS.includes(input.preset) ? input.preset : 'custom' };
  for (const control of FILM_LOOK_CONTROLS) {
    const value = input[control.id];
    if (control.type === 'color') look[control.id] = typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : control.def;
    else if (control.type === 'toggle') look[control.id] = typeof value === 'boolean' ? value : control.def;
    else if (control.type === 'select') look[control.id] = control.options.some((option) => option.id === value) ? value : control.def;
    else {
      const amount = Number.isFinite(value) ? Number(clampNumber(value, control).toFixed(4)) : control.def;
      // Legacy readers reject unknown fields. Cached renders also key on the exact serialized look.
      if (!control.sparse || amount !== control.def) look[control.id] = amount;
    }
  }
  return look;
}

// Inlined by the preview runtime. This check also keeps the footage renderer
// on the browser compositor when a look needs display primitives.
export function hasFilmLookDisplay(look) {
  return Boolean(look && (look.phosphorMask > 0 || look.scanlines > 0 || look.glow > 0 || look.curvature > 0 || look.tubeAperture > 0
    || (typeof look.screenTint === 'string' && /^#[0-9a-f]{6}$/i.test(look.screenTint) && look.screenTint.toLowerCase() !== '#ffffff')));
}

/** True when the look changes nothing (every effect at zero), so a render can skip it. */
export function isFilmLookNeutral(look) {
  const settings = normalizeFilmLook(look);
  if (!settings) return true;
  // Apart from the screen tint, colors, toggles and modifiers shape an active effect.
  return !hasFilmLookDisplay(settings) && FILM_LOOK_CONTROLS.every((control) => control.type || control.modifier || (settings[control.id] ?? control.def) === 0);
}

/**
 * The look in prompt language: the vocabulary a user pastes into an image or
 * video prompt to ask for the same qualities at generation time. Lists only the
 * effects that are on, strongest first.
 */
export function describeFilmLook(look) {
  const settings = normalizeFilmLook(look);
  if (!settings) return '';
  const phrases = FILM_LOOK_CONTROLS
    .filter((control) => !control.type && control.words && Math.abs(settings[control.id]) >= 0.08
      && (!control.modifier || Math.abs(settings[control.modifier]) >= 0.08))
    .sort((a, b) => Math.abs(settings[b.id]) - Math.abs(settings[a.id]))
    .map((control) => control.words(settings[control.id]));
  if (settings.grainColor && settings.grain >= 0.08) phrases.splice(1, 0, 'colored noise speckle');
  if (settings.filmStock >= 0.08) {
    const stock = FILM_LOOK_STOCK_TYPES.find((entry) => entry.id === settings.stockType);
    if (stock) phrases.unshift(`${stock.label} film stock`);
  }
  if (settings.gateBorder >= 0.08) {
    const gate = settings.gateFormat === 'super8' ? 'Super 8 film gate with sprocket hole' : `${settings.gateFormat} rounded film gate`;
    phrases.push(gate);
  }
  // The strongest eight read as direction; a longer list reads as noise.
  return [...new Set(phrases)].slice(0, 8).join(', ');
}

/**
 * The look at a fraction of its strength: every effect scaled toward zero (1 =
 * as given, 0 = clean). Standalone screen tint scales toward white. Shaping
 * values keep their settings.
 */
export function scaleFilmLook(look, amount) {
  const settings = normalizeFilmLook(look);
  if (!settings) return null;
  const k = Math.min(1, Math.max(0, Number(amount) || 0));
  const scaled = { ...settings };
  for (const control of FILM_LOOK_CONTROLS) {
    if (!control.type && !control.modifier && control.id in settings) scaled[control.id] = settings[control.id] * k;
  }
  scaled.screenTint = '#' + [1, 3, 5].map((i) => {
    const channel = parseInt(settings.screenTint.slice(i, i + 2), 16);
    return Math.round(255 + (channel - 255) * k).toString(16).padStart(2, '0');
  }).join('');
  return normalizeFilmLook(scaled);
}

/** True when two looks set every control the same (their preset names aside). */
export function sameFilmLook(a, b) {
  const left = normalizeFilmLook(a);
  const right = normalizeFilmLook(b);
  if (!left || !right) return left === right;
  return left.version === right.version && FILM_LOOK_CONTROLS.every((control) => left[control.id] === right[control.id]);
}

/**
 * The SVG `<filter>` for a look at one frame, in a `<svg>` element sized to
 * nothing, plus the CSS filter reference that applies it. `width`/`height` are
 * the CSS pixel size of the element being filtered: every radius and offset is a
 * fraction of them, so the same look reads the same on a phone preview, the
 * 1920-wide render and a 4K still.
 *
 * SELF-CONTAINED by contract (inlined into sandboxed pages via toString()).
 * `look` is a normalized look; missing values read as their neutral.
 */
export function filmLookFilterMarkup(look, { frame = 0, width = 1920, height = 1080, id = 'portos-film-look', annotate = false } = {}) {
  const tag = (name) => (annotate ? ` data-fl="${name}"` : '');
  const v = (key, neutral = 0) => (look && Number.isFinite(look[key]) ? look[key] : neutral);
  const hex = (key, fallback) => (look && typeof look[key] === 'string' && /^#[0-9a-f]{6}$/i.test(look[key]) ? look[key] : fallback);
  const rgb = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
  const n = (value) => Number(value.toFixed(4));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const f = Math.max(0, Math.floor(frame));
  // Integer hash → [0, 1): the same frame hashes the same in every browser.
  const hash = (seed) => {
    let x = Math.imul(seed + 0x9e3779b9, 0x85ebca6b) >>> 0;
    x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35) >>> 0; x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  };
  const LUMA = '0.2126 0.7152 0.0722';
  const lumaRgb = `${LUMA} 0 0 ${LUMA} 0 0 ${LUMA} 0 0 0 0 0 1 0`;
  const parts = [];
  let cur = 'SourceGraphic';
  let step = 0;
  const next = () => `s${step++}`;
  const emit = (markup, name = next()) => { parts.push(markup.replace('result=""', `result="${name}"`)); cur = name; return name; };

  const ver = look?.version || 1;
  // Opaque base: letterbox and transparent areas blend as black, so every
  // arithmetic step below works on alpha 1 and the edges stay clean.
  emit('<feFlood flood-color="#000" result=""/>', 'bg');
  if (ver >= 2) emit('<feComponentTransfer in="SourceGraphic" result=""><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>');
  else emit(`<feComposite in="SourceGraphic" in2="bg" operator="over" result=""/>`);

  // Version 3 photochemical film stock emulsion profiles: 3x3 spectral dye matrix
  // plus characteristic toe/shoulder/gamma/crossover curve parameters. Self-contained.
  const STOCKS = {
    'vision3-50d': { m: [1.04, -0.02, -0.02, -0.01, 1.02, -0.01, 0.01, 0.03, 0.96], toe: 0.16, shoulder: 0.48, gamma: 0.02, lean: [0.04, -0.01, -0.05] },
    'vision3-250d': { m: [1.06, -0.04, -0.02, -0.02, 1.03, -0.01, 0.02, 0.06, 0.92], toe: 0.24, shoulder: 0.56, gamma: 0.03, lean: [0.08, -0.02, -0.09] },
    'vision3-500t': { m: [1.07, -0.05, -0.02, -0.03, 1.01, 0.02, -0.04, 0.07, 0.97], toe: 0.3, shoulder: 0.58, gamma: 0.04, lean: [0.11, -0.03, -0.12] },
    'kodak-2383': { m: [1.09, -0.06, -0.03, -0.04, 1.04, 0, -0.04, 0.09, 0.95], toe: 0.44, shoulder: 0.65, gamma: 0.07, lean: [0.14, -0.04, -0.16] },
    'ektachrome-100d': { m: [1.08, -0.06, -0.02, -0.03, 1.05, -0.02, -0.03, -0.02, 1.05], toe: 0.42, shoulder: 0.35, gamma: 0.11, lean: [0.02, -0.01, 0.04] },
    'portra-400': { m: [1.05, 0.01, -0.06, 0.02, 0.99, -0.01, 0.03, 0.05, 0.92], toe: 0.12, shoulder: 0.68, gamma: -0.02, lean: [0.06, 0.01, -0.07] },
    'kodachrome-64': { m: [1.12, -0.06, -0.06, -0.02, 1, 0.02, -0.05, 0.1, 0.95], toe: 0.46, shoulder: 0.5, gamma: 0.1, lean: [0.11, -0.02, -0.1] },
    'fuji-eterna': { m: [0.97, 0.03, 0, -0.02, 1.05, -0.03, 0.01, 0.05, 0.94], toe: 0.22, shoulder: 0.68, gamma: -0.03, lean: [-0.04, 0.04, -0.03] },
    'trix-bw': { m: [0.34, 0.56, 0.1, 0.34, 0.56, 0.1, 0.34, 0.56, 0.1], toe: 0.55, shoulder: 0.45, gamma: 0.14, lean: [0.01, 0.004, -0.012] },
    'double-x-bw': { m: [0.29, 0.59, 0.12, 0.29, 0.59, 0.12, 0.29, 0.59, 0.12], toe: 0.36, shoulder: 0.6, gamma: 0.06, lean: [0.006, 0.003, -0.008] },
  };
  const stockAmt = ver >= 3 ? v('filmStock') : 0;
  const stock = stockAmt > 0 ? (STOCKS[look?.stockType] || STOCKS['vision3-250d']) : null;
  if (stock) {
    const id3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const mix = (idx) => n(id3[idx] + (stock.m[idx] - id3[idx]) * stockAmt);
    const mat = `${mix(0)} ${mix(1)} ${mix(2)} 0 0 ${mix(3)} ${mix(4)} ${mix(5)} 0 0 ${mix(6)} ${mix(7)} ${mix(8)} 0 0 0 0 0 1 0`;
    emit(`<feColorMatrix in="${cur}" type="matrix" values="${mat}" result=""/>`);
  }

  // Version 1 stays byte-for-byte identical. The new curve is evaluated before
  // glow so optical effects cannot clip the source before its shoulder acts.
  if (ver >= 2 && (v('shoulder') || v('toe') || v('crossover') || stock)) {
    const effToe = Math.min(1.25, v('toe') + (stock ? stock.toe * stockAmt : 0));
    const effShoulder = Math.min(1.25, v('shoulder') + (stock ? stock.shoulder * stockAmt : 0));
    const effGamma = stock ? stock.gamma * stockAmt : 0;
    const curve = (x) => {
      const shaped = effGamma ? Math.min(1, Math.max(0, x + effGamma * (2 * x - 1) * 2 * x * (1 - x))) : x;
      if (shaped < 0.25) return shaped * (1 - effToe * 0.6 * (1 - shaped / 0.25) ** 2);
      if (shaped <= 0.55) return shaped;
      const t = (shaped - 0.55) / 0.45;
      return 0.55 + 0.45 * t / (1 + effShoulder * 0.8 * t);
    };
    // Dye crossover: each channel bends away from the shared curve in opposite
    // directions below and above middle gray (zero at black, gray and white), so
    // shadows lean cyan-green and highlights amber without moving the end points.
    const lean = { R: 0.13, G: -0.045, B: -0.15 };
    const sLean = stock ? { R: stock.lean[0] * stockAmt, G: stock.lean[1] * stockAmt, B: stock.lean[2] * stockAmt } : { R: 0, G: 0, B: 0 };
    const tables = ['R', 'G', 'B'].map((c) => Array.from({ length: 256 }, (_, i) => {
      const x = i / 255;
      const y = curve(x) + (v('crossover') * lean[c] + sLean[c]) * (2 * x - 1) * 4 * x * (1 - x);
      return n(Math.min(1, Math.max(0, y)));
    }).join(' '));
    emit(`<feComponentTransfer in="${cur}" result="">${['R', 'G', 'B'].map((c, i) => `<feFunc${c} type="table" tableValues="${tables[i]}"/>`).join('')}</feComponentTransfer>`);
  }
  const colorDensity = ver >= 3 ? v('colorDensity') : 0;
  if (colorDensity > 0) {
    // Subtractive CMY film density: deepens saturated hues proportionally to positive chroma
    // excess max(0, C - L) while leaving neutral grays, blacks and whites completely untouched.
    // Applied right after the emulsion curve (before lens/bloom/halation) as an emulsion dye property.
    const pic = cur;
    const k = n(0.62 * colorDensity);
    const excess = emit(`<feColorMatrix in="${pic}" type="matrix" values="0.7874 -0.7152 -0.0722 0 0 -0.2126 0.2848 -0.0722 0 0 -0.2126 -0.7152 0.9278 0 0 0 0 0 1 0" result=""/>`);
    const factor = emit(`<feColorMatrix in="${excess}" type="matrix" values="${-k} ${-k} ${-k} 0 1 ${-k} ${-k} ${-k} 0 1 ${-k} ${-k} ${-k} 0 1 0 0 0 1 0" result=""/>`);
    emit(`<feBlend in="${pic}" in2="${factor}" mode="multiply" result=""/>`);
  }
  if (ver >= 2 && v('highlightChroma')) {
    const pic = cur;
    const mask = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${LUMA} 0 0" result=""/>`);
    const neutral = emit(`<feColorMatrix in="${pic}" type="saturate" values="${n(1 - 0.65 * v('highlightChroma'))}" result=""/>`);
    const local = emit(`<feComposite in="${neutral}" in2="${mask}" operator="in" result=""/>`);
    emit(`<feComposite in="${local}" in2="${pic}" operator="over" result=""/>`);
  }

  const weave = v('weave');
  if (weave > 0) {
    // A rate of 1 is the original drift, byte for byte.
    const p = f * v('weaveRate', 1);
    const dx = weave * 0.004 * w * (Math.sin(p * 0.37) + 0.6 * Math.sin(p * 1.13)) / 1.6;
    const dy = weave * 0.004 * h * (Math.cos(p * 0.29) + 0.6 * Math.sin(p * 0.91)) / 1.6;
    emit(`<feOffset${tag('weave')} in="${cur}" dx="${n(dx)}" dy="${n(dy)}" result=""/>`);
  }
  const defocus = v('defocus');
  const filmRes = ver >= 3 ? v('filmResolution') : 0;
  if (defocus > 0 || filmRes > 0) {
    // Optical gauge softness (filmResolution) folds in quadrature with lens defocus so both stay a single pass.
    const dSigma = defocus > 0 ? Math.pow(defocus, 1.5) * 0.014 * w : 0;
    const rSigma = filmRes > 0 ? 0.0012 * filmRes * w : 0;
    const sigma = dSigma > 0 && rSigma > 0 ? Math.hypot(dSigma, rSigma) : dSigma || rSigma;
    emit(`<feGaussianBlur in="${cur}" stdDeviation="${n(sigma)}" edgeMode="duplicate" result=""/>`);
  }
  const edgeSoftness = v('edgeSoftness');
  if (edgeSoftness > 0) {
    // Sharp center, blurred rim: picture × mask + blur × (1 − mask), the mask a soft-edged lit rectangle.
    const pic = cur;
    const blurred = emit(`<feGaussianBlur in="${pic}" stdDeviation="${n((0.001 + 0.006 * edgeSoftness) * w)}" edgeMode="duplicate" result=""/>`);
    const inset = 0.1 + 0.16 * edgeSoftness;
    const lit = emit(`<feFlood flood-color="#fff" x="${n(w * inset)}" y="${n(h * inset)}" width="${n(w * (1 - 2 * inset))}" height="${n(h * (1 - 2 * inset))}" result=""/>`);
    const mask = emit(`<feGaussianBlur in="${lit}" stdDeviation="${n(0.09 * w)}" x="0" y="0" width="${n(w)}" height="${n(h)}" result=""/>`);
    const sharp = emit(`<feComposite in="${pic}" in2="${mask}" operator="in" result=""/>`);
    const rim = emit(`<feComposite in="${blurred}" in2="${mask}" operator="arithmetic" k1="-1" k2="1" k3="0" k4="0" result=""/>`);
    emit(`<feComposite in="${sharp}" in2="${rim}" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result=""/>`);
  }
  const smear = v('smear');
  if (smear > 0) emit(`<feGaussianBlur in="${cur}" stdDeviation="${n(smear * 0.0045 * w)} 0" edgeMode="duplicate" result=""/>`);

  const bleed = v('bleed');
  if (bleed > 0) {
    const pic = cur;
    const blurred = emit(`<feGaussianBlur in="${pic}" stdDeviation="${n(bleed * 0.02 * w)} 0" edgeMode="duplicate" result=""/>`);
    const lumaPic = emit(`<feColorMatrix in="${pic}" type="matrix" values="${lumaRgb}" result=""/>`);
    const lumaBlur = emit(`<feColorMatrix in="${blurred}" type="matrix" values="${lumaRgb}" result=""/>`);
    // Blurred color, original brightness: d = 0.5 + (blur − lumaBlur)/2, then lumaPic + 2d − 1.
    const d = emit(`<feComposite in="${blurred}" in2="${lumaBlur}" operator="arithmetic" k1="0" k2="0.5" k3="-0.5" k4="0.5" result=""/>`);
    emit(`<feComposite in="${lumaPic}" in2="${d}" operator="arithmetic" k1="0" k2="1" k3="2" k4="-1" result=""/>`);
  }
  const chroma = v('chroma');
  if (chroma > 0) {
    const pic = cur;
    const shift = n(chroma * 0.004 * w);
    const r = emit(`<feColorMatrix in="${pic}" type="matrix" values="1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0" result=""/>`);
    const rs = emit(`<feOffset in="${r}" dx="${shift}" dy="0" result=""/>`);
    const g = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0" result=""/>`);
    const b = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0" result=""/>`);
    const bs = emit(`<feOffset in="${b}" dx="-${shift}" dy="0" result=""/>`);
    const rg = emit(`<feComposite in="${rs}" in2="${g}" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result=""/>`);
    emit(`<feComposite in="${rg}" in2="${bs}" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result=""/>`);
  }
  const diffusion = v('diffusion');
  if (diffusion > 0) {
    const pic = cur;
    const glow = emit(`<feGaussianBlur in="${pic}" stdDeviation="${n((0.01 + 0.02 * diffusion) * w)}" edgeMode="duplicate" result=""/>`);
    emit(`<feComposite in="${pic}" in2="${glow}" operator="arithmetic" k1="0" k2="${n(1 - 0.25 * diffusion)}" k3="${n(0.55 * diffusion)}" k4="0" result=""/>`);
  }
  const bloom = ver >= 3 ? v('bloom') : 0;
  const halation = v('halation');
  if (ver >= 3 && (bloom > 0 || halation > 0)) {
    const pic = cur;
    let glow = null;
    if (bloom > 0) {
      // Dehancer-style optical highlight bloom: per-channel highlight isolation preserves source highlight
      // color (warm bulbs stay warm, neon stays neon) and spreads cleanly with one optical kernel.
      const thresh = v('bloomThreshold', 0.72);
      const reach = v('bloomSpread', 0.45);
      const span = Math.max(0.05, 1 - thresh);
      const bSlope = n(1 / span);
      const bInt = n(-thresh / span);
      const highlights = emit(`<feComponentTransfer in="${pic}" result=""><feFuncR type="linear" slope="${bSlope}" intercept="${bInt}"/><feFuncG type="linear" slope="${bSlope}" intercept="${bInt}"/><feFuncB type="linear" slope="${bSlope}" intercept="${bInt}"/></feComponentTransfer>`);
      const blurred = emit(`<feGaussianBlur in="${highlights}" stdDeviation="${n((0.006 + 0.028 * reach) * w)}" edgeMode="duplicate" result=""/>`);
      const bGain = n(bloom * (0.78 + 0.58 * reach));
      glow = emit(`<feComponentTransfer in="${blurred}" result=""><feFuncR type="linear" slope="${bGain}" intercept="0"/><feFuncG type="linear" slope="${bGain}" intercept="0"/><feFuncB type="linear" slope="${bGain}" intercept="0"/></feComponentTransfer>`);
    }
    if (halation > 0) {
      // Photochemical dual-zone halation: red-weighted highlight isolation above halationThreshold,
      // blurred once and mapped through a nonlinear RGB response curve so the bright core glows
      // warm amber-orange while the lower-intensity outer skirt falls off into deep crimson-red.
      const [hr, hg, hb] = rgb(hex('halationColor', '#ff5a1f'));
      const reach = v('halationSpread');
      const redLuma = '0.55 0.35 0.10';
      const redLumaRgb = `${redLuma} 0 0 ${redLuma} 0 0 ${redLuma} 0 0 0 0 0 1 0`;
      const thresh = v('halationThreshold', 0.62);
      const span = Math.max(0.05, 1 - thresh);
      const hSlope = n(1 / span);
      const hInt = n(-thresh / span);
      const luma = emit(`<feColorMatrix in="${pic}" type="matrix" values="${redLumaRgb}" result=""/>`);
      const bright = emit(`<feComponentTransfer in="${luma}" result=""><feFuncR type="linear" slope="${hSlope}" intercept="${hInt}"/><feFuncG type="linear" slope="${hSlope}" intercept="${hInt}"/><feFuncB type="linear" slope="${hSlope}" intercept="${hInt}"/></feComponentTransfer>`);
      const spread = emit(`<feGaussianBlur in="${bright}" stdDeviation="${n((0.004 + 0.009 * halation + 0.028 * reach) * w)}" edgeMode="duplicate" result=""/>`);
      const hGain = halation * (1.25 + 1.15 * reach);
      const hTables = [0, 1, 2].map((ch) => Array.from({ length: 256 }, (_, i) => {
        const t = i / 255;
        const val = ch === 0 ? hr * hGain * t * (1.1 - 0.1 * t)
          : ch === 1 ? (hg * 0.38 + (1 - hg) * 0.42 * t) * hGain * t
            : hb * 0.45 * hGain * t * t;
        return n(Math.min(1, Math.max(0, val)));
      }).join(' '));
      const halo = emit(`<feComponentTransfer in="${spread}" result="">${['R', 'G', 'B'].map((c, i) => `<feFunc${c} type="table" tableValues="${hTables[i]}"/>`).join('')}</feComponentTransfer>`);
      glow = glow ? emit(`<feComposite in="${glow}" in2="${halo}" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result=""/>`) : halo;
    }
    emit(`<feBlend in="${glow}" in2="${pic}" mode="screen" result=""/>`);
  } else if (halation > 0) {
    const pic = cur;
    const [hr, hg, hb] = rgb(hex('halationColor', '#ff5a1f'));
    const reach = v('halationSpread');
    const luma = emit(`<feColorMatrix in="${pic}" type="matrix" values="${lumaRgb}" result=""/>`);
    const bright = emit(`<feComponentTransfer in="${luma}" result=""><feFuncR type="linear" slope="2.5" intercept="-1.5"/><feFuncG type="linear" slope="2.5" intercept="-1.5"/><feFuncB type="linear" slope="2.5" intercept="-1.5"/></feComponentTransfer>`);
    const spread = emit(`<feGaussianBlur in="${bright}" stdDeviation="${n((ver === 2 ? 0.001 + 0.006 * halation + 0.03 * reach : 0.008 + 0.03 * halation) * w)}" edgeMode="duplicate" result=""/>`);
    const tinted = emit(`<feColorMatrix in="${spread}" type="matrix" values="${n(hr)} 0 0 0 0 0 ${n(hg)} 0 0 0 0 0 ${n(hb)} 0 0 0 0 0 1 0" result=""/>`);
    // A wider halo spreads the same light thinner; lift it so spread changes reach, not strength.
    emit(`<feComposite in="${pic}" in2="${tinted}" operator="arithmetic" k1="0" k2="1" k3="${n(1.3 * halation * (1 + 1.5 * reach))}" k4="0" result=""/>`);
  }

  // Tone: exposure, contrast, fade, flicker, breath, warmth and tint fold into one
  // linear transfer per channel (v' = slope·v + intercept).
  const exposure = v('exposure');
  const contrast = v('contrast');
  const fade = v('fade');
  const flicker = v('flicker');
  const breath = ver >= 3 ? v('breath') : 0;
  const warmth = v('warmth');
  const tint = v('tint');
  if (exposure || contrast || fade || flicker || breath || warmth || tint) {
    // Below full speed the exposure glides from one frame's random value to the next; at 1 it is the per-frame hash.
    const at = f * v('flickerRate', 1);
    const i = Math.floor(at);
    const wobble = hash(i) + (hash(i + 1) - hash(i)) * (at - i);
    const bExp = breath > 0 ? (Math.sin(f * 0.067) * 0.55 + Math.sin(f * 0.173 + 1.4) * 0.3 + Math.cos(f * 0.031 + 2.7) * 0.15) * breath : 0;
    const bCon = breath > 0 ? (Math.cos(f * 0.041 + 1.9) * 0.65 + Math.sin(f * 0.119 + 0.3) * 0.35) * breath : 0;
    const bCol = breath > 0 ? (Math.sin(f * 0.053 + 0.8) * 0.6 + Math.cos(f * 0.137 + 2.1) * 0.4) * breath : 0;
    const e = Math.pow(2, exposure + 0.09 * bExp) * (1 + flicker * 0.12 * (wobble * 2 - 1));
    const c = 1 + (contrast + 0.06 * bCon) * 0.8;
    const s = 1 - 0.28 * fade;
    const slope = e * c * s;
    const intercept = s * ((1 - c) / 2) + 0.2 * fade;
    const effWarmth = warmth + 0.08 * bCol;
    const effTint = tint + 0.04 * bCol;
    const channel = { r: (1 + 0.18 * effWarmth) * (1 + 0.07 * effTint), g: 1 - 0.15 * effTint, b: (1 - 0.18 * effWarmth) * (1 + 0.07 * effTint) };
    const dynamicTone = flicker > 0 || breath > 0;
    const fn = (name, scale) => `<feFunc${name}${dynamicTone ? tag(`tone-${name.toLowerCase()}`) : ''} type="linear" slope="${n(slope * scale)}" intercept="${n(intercept * scale)}"/>`;
    emit(`<feComponentTransfer in="${cur}" result="">${fn('R', channel.r)}${fn('G', channel.g)}${fn('B', channel.b)}</feComponentTransfer>`);
  }
  const saturation = v('saturation');
  if (saturation) emit(`<feColorMatrix in="${cur}" type="saturate" values="${n(Math.max(0, 1 + saturation))}" result=""/>`);
  const cast = v('cast');
  if (cast > 0) {
    const pic = cur;
    if (ver >= 3) {
      // Premultiplied flood-opacity blends at `cast` strength in one pass without duplicating the upstream chain.
      const flood = emit(`<feFlood flood-color="${hex('castColor', '#b9c04a')}" flood-opacity="${n(cast)}" result=""/>`);
      emit(`<feBlend in="${flood}" in2="${pic}" mode="soft-light" result=""/>`);
    } else {
      const flood = emit(`<feFlood flood-color="${hex('castColor', '#b9c04a')}" result=""/>`);
      const blended = emit(`<feBlend in="${flood}" in2="${pic}" mode="soft-light" result=""/>`);
      emit(`<feComposite in="${pic}" in2="${blended}" operator="arithmetic" k1="0" k2="${n(1 - cast)}" k3="${n(cast)}" k4="0" result=""/>`);
    }
  }
  const split = v('splitTone');
  if (split > 0) {
    const pic = cur;
    if (ver >= 3) {
      const hiMask = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${n(0.2126 * split)} ${n(0.7152 * split)} ${n(0.0722 * split)} 0 0" result=""/>`);
      const loMask = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${n(-0.2126 * split)} ${n(-0.7152 * split)} ${n(-0.0722 * split)} 0 ${n(split)}" result=""/>`);
      const hiFlood = emit(`<feFlood flood-color="${hex('highlightColor', '#ffb067')}" result=""/>`);
      const loFlood = emit(`<feFlood flood-color="${hex('shadowColor', '#1f4a46')}" result=""/>`);
      const hi = emit(`<feComposite in="${hiFlood}" in2="${hiMask}" operator="in" result=""/>`);
      const lo = emit(`<feComposite in="${loFlood}" in2="${loMask}" operator="in" result=""/>`);
      const withHi = emit(`<feBlend in="${hi}" in2="${pic}" mode="soft-light" result=""/>`);
      emit(`<feBlend in="${lo}" in2="${withHi}" mode="soft-light" result=""/>`);
    } else {
      const hiMask = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${LUMA} 0 0" result=""/>`);
      const loMask = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -0.2126 -0.7152 -0.0722 0 1" result=""/>`);
      const hiFlood = emit(`<feFlood flood-color="${hex('highlightColor', '#ffb067')}" result=""/>`);
      const loFlood = emit(`<feFlood flood-color="${hex('shadowColor', '#1f4a46')}" result=""/>`);
      const hi = emit(`<feComposite in="${hiFlood}" in2="${hiMask}" operator="in" result=""/>`);
      const lo = emit(`<feComposite in="${loFlood}" in2="${loMask}" operator="in" result=""/>`);
      const withHi = emit(`<feBlend in="${hi}" in2="${pic}" mode="soft-light" result=""/>`);
      const withLo = emit(`<feBlend in="${lo}" in2="${withHi}" mode="soft-light" result=""/>`);
      emit(`<feComposite in="${pic}" in2="${withLo}" operator="arithmetic" k1="0" k2="${n(1 - split)}" k3="${n(split)}" k4="0" result=""/>`);
    }
  }

  const grain = v('grain');
  if (grain > 0) {
    const pic = cur;
    const size = v('grainSize', 0.35);
    if (ver >= 3) {
      const rough = v('grainRoughness', 0.45);
      const restraint = v('grainHighlights', 0.35);
      const fineFreq = Math.min(1.5, (1.05 - 0.72 * size) * (1920 / w));
      const fineRaw = emit(`<feTurbulence${tag('grain-fine')} type="fractalNoise" baseFrequency="${n(fineFreq)}" numOctaves="3" seed="${(f % 9973) + 1}" stitchTiles="noStitch" result=""/>`);
      const toTone = (src) => (look && look.grainColor === true
        ? emit(`<feColorMatrix in="${src}" type="matrix" values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1" result=""/>`)
        : emit(`<feColorMatrix in="${src}" type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result=""/>`));
      let grainTex = toTone(fineRaw);
      if (rough > 0.05) {
        const clumpFreq = Math.min(1.2, Math.max(0.06, fineFreq * (0.48 - 0.16 * rough)));
        const clumpRaw = emit(`<feTurbulence${tag('grain-clump')} type="fractalNoise" baseFrequency="${n(clumpFreq)}" numOctaves="2" seed="${((f * 3 + 17) % 9973) + 1}" stitchTiles="noStitch" result=""/>`);
        const clumpTone = toTone(clumpRaw);
        const mix = n(0.42 * rough);
        grainTex = emit(`<feComposite in="${grainTex}" in2="${clumpTone}" operator="arithmetic" k1="0" k2="${n(1 - mix)}" k3="${mix}" k4="0" result=""/>`);
      }
      if (size > 0.4 && rough > 0.2) {
        const grainSigma = n(Math.max(0.35, (size - 0.35) * rough * 0.0014 * w));
        grainTex = emit(`<feGaussianBlur in="${grainTex}" stdDeviation="${grainSigma}" edgeMode="duplicate" result=""/>`);
      }
      if (restraint > 0.01) {
        // Silver-halide tonal weight curve: peaks in midtones, tapers cleanly in deep blacks and bright highlights.
        // Because overlay(0.5 + w·(n - 0.5), pic) ≡ (1 - w)·pic + w·overlay(n, pic), modulating the grain
        // before blending avoids duplicating the upstream picture chain.
        const luma = emit(`<feColorMatrix in="${pic}" type="matrix" values="${lumaRgb}" result=""/>`);
        const tbl = Array.from({ length: 256 }, (_, i) => {
          const x = i / 255;
          const bell = Math.pow(4 * x * (1 - x), 0.75) * (1 - 0.25 * x);
          const weight = grain * ((1 - restraint) + restraint * Math.min(1, bell * 1.18));
          return n(Math.min(1, Math.max(0, weight)));
        }).join(' ');
        const weightMap = emit(`<feComponentTransfer in="${luma}" result=""><feFuncR type="table" tableValues="${tbl}"/><feFuncG type="table" tableValues="${tbl}"/><feFuncB type="table" tableValues="${tbl}"/></feComponentTransfer>`);
        const modGrain = emit(`<feComposite in="${grainTex}" in2="${weightMap}" operator="arithmetic" k1="1" k2="0" k3="-0.5" k4="0.5" result=""/>`);
        emit(`<feBlend in="${modGrain}" in2="${pic}" mode="overlay" result=""/>`);
      } else {
        const gSlope = n(grain);
        const gInt = n(0.5 * (1 - grain));
        const modGrain = emit(`<feComponentTransfer in="${grainTex}" result=""><feFuncR type="linear" slope="${gSlope}" intercept="${gInt}"/><feFuncG type="linear" slope="${gSlope}" intercept="${gInt}"/><feFuncB type="linear" slope="${gSlope}" intercept="${gInt}"/></feComponentTransfer>`);
        emit(`<feBlend in="${modGrain}" in2="${pic}" mode="overlay" result=""/>`);
      }
    } else {
      // Grain features scale with the frame: the same look is as fine on a 4K still as in a phone preview.
      const base = Math.min(1.5, (0.95 - 0.7 * size) * (1920 / w));
      const noise = emit(`<feTurbulence${tag('grain-fine')} type="fractalNoise" baseFrequency="${n(base)}" numOctaves="2" seed="${(f % 9973) + 1}" stitchTiles="noStitch" result=""/>`);
      const mono = look && look.grainColor === true
        ? emit(`<feColorMatrix in="${noise}" type="matrix" values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1" result=""/>`)
        : emit(`<feColorMatrix in="${noise}" type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result=""/>`);
      const blended = emit(`<feBlend in="${mono}" in2="${pic}" mode="overlay" result=""/>`);
      emit(`<feComposite in="${pic}" in2="${blended}" operator="arithmetic" k1="0" k2="${n(1 - grain)}" k3="${n(grain)}" k4="0" result=""/>`);
    }
  }
  const dust = ver >= 3 ? v('dust') : 0;
  if (dust > 0) {
    // Sparse positive white dust specks and dark emulsion dirt flecks shifting per frame.
    const pic = cur;
    const dFreq = Math.min(0.45, Math.max(0.03, 0.14 * (1920 / w)));
    const whiteNoise = emit(`<feTurbulence${tag('dust-white')} type="fractalNoise" baseFrequency="${n(dFreq)}" numOctaves="2" seed="${((f * 29 + 131) % 9973) + 1}" stitchTiles="noStitch" result=""/>`);
    const wCut = 0.855 - 0.065 * dust;
    const wPeaks = emit(`<feComponentTransfer in="${whiteNoise}" result=""><feFuncR type="linear" slope="32" intercept="${n(-32 * wCut)}"/><feFuncG type="linear" slope="0" intercept="0"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`);
    const wGain = n(0.85 * dust);
    const wSpecks = emit(`<feColorMatrix in="${wPeaks}" type="matrix" values="${wGain} 0 0 0 0 ${wGain} 0 0 0 0 ${wGain} 0 0 0 0 0 0 0 0 1" result=""/>`);
    const withWhite = emit(`<feBlend in="${wSpecks}" in2="${pic}" mode="screen" result=""/>`);
    const darkNoise = emit(`<feTurbulence${tag('dust-dark')} type="fractalNoise" baseFrequency="${n(dFreq * 0.85)}" numOctaves="2" seed="${((f * 41 + 509) % 9973) + 1}" stitchTiles="noStitch" result=""/>`);
    const dCut = 0.86 - 0.06 * dust;
    const dPeaks = emit(`<feComponentTransfer in="${darkNoise}" result=""><feFuncR type="linear" slope="32" intercept="${n(-32 * dCut)}"/><feFuncG type="linear" slope="0" intercept="0"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer>`);
    const dGain = n(-0.78 * dust);
    const dMask = emit(`<feColorMatrix in="${dPeaks}" type="matrix" values="${dGain} 0 0 0 1 ${dGain} 0 0 0 1 ${dGain} 0 0 0 1 0 0 0 0 1" result=""/>`);
    emit(`<feBlend in="${withWhite}" in2="${dMask}" mode="multiply" result=""/>`);
  }
  const scratches = ver >= 3 ? v('scratches') : 0;
  if (scratches > 0) {
    // Persistent-run vertical transport scratches (integer bounds keep SVG and WebGL2 pixel-locked).
    const slots = Math.min(5, Math.max(1, Math.ceil(scratches * 5)));
    let acc = cur;
    let blackBg = null;
    let whiteBg = null;
    for (let s = 0; s < slots; s++) {
      const life = 7 + s * 4;
      const runId = Math.floor(f / life);
      const activeSlot = hash(runId * 97 + s * 313 + 7) <= 0.35 + 0.55 * scratches;
      if (!activeSlot && !annotate) continue;
      let sx = 0; let sy = 0; let sw = 0; let sh = 0; let strength = 0;
      if (activeSlot) {
        const baseX = 0.07 + 0.86 * hash(runId * 193 + s * 521 + 19);
        const jitter = (hash(f * 13 + s * 71) - 0.5) * 0.004;
        sx = Math.max(0, Math.min(w - 2, Math.round((baseX + jitter) * w)));
        sw = Math.max(1, Math.round((0.0008 + 0.0008 * hash(runId * 43 + s)) * w));
        const partial = hash(runId * 67 + s * 11) > 0.55;
        sy = partial ? Math.round(hash(f * 17 + s * 89) * h * 0.55) : 0;
        sh = partial ? Math.min(h - sy, Math.max(Math.round(h * 0.25), Math.round((0.3 + 0.55 * hash(f * 23 + s * 47)) * h))) : h;
        strength = Math.min(0.85, (0.28 + 0.52 * hash(f * 5 + s * 29)) * scratches);
      }
      const prev = acc;
      let blended;
      if (s % 2 === 0) {
        if (!blackBg) blackBg = emit(`<feFlood flood-color="#000000" x="0" y="0" width="${w}" height="${h}" result=""/>`);
        const hexL = activeSlot ? Math.round(255 * strength).toString(16).padStart(2, '0') : '00';
        const line = emit(`<feFlood${tag(`scratch-${s}`)} flood-color="#${hexL}${hexL}${hexL}" x="${sx}" y="${sy}" width="${sw}" height="${sh}" result=""/>`);
        const flat = emit(`<feComposite in="${line}" in2="${blackBg}" operator="over" result=""/>`);
        blended = emit(`<feBlend in="${flat}" in2="${prev}" mode="screen" result=""/>`);
      } else {
        if (!whiteBg) whiteBg = emit(`<feFlood flood-color="#ffffff" x="0" y="0" width="${w}" height="${h}" result=""/>`);
        const hexL = activeSlot ? Math.round(255 * (1 - strength * 0.85)).toString(16).padStart(2, '0') : 'ff';
        const line = emit(`<feFlood${tag(`scratch-${s}`)} flood-color="#${hexL}${hexL}${hexL}" x="${sx}" y="${sy}" width="${sw}" height="${sh}" result=""/>`);
        const mask = emit(`<feComposite in="${line}" in2="${whiteBg}" operator="over" result=""/>`);
        blended = emit(`<feBlend in="${prev}" in2="${mask}" mode="multiply" result=""/>`);
      }
      acc = annotate
        ? emit(`<feComposite${tag(`scratch-sel-${s}`)} in="${blended}" in2="${prev}" operator="arithmetic" k1="0" k2="${activeSlot ? 1 : 0}" k3="${activeSlot ? 0 : 1}" k4="0" result=""/>`)
        : blended;
    }
  }
  const tape = v('tapeNoise');
  if (tape > 0) {
    const pic = cur;
    const bands = emit(`<feTurbulence${tag('tape')} type="fractalNoise" baseFrequency="${n(0.0015 * (1920 / w))} ${n(0.45 * (1080 / h))}" numOctaves="1" seed="${((f * 7) % 9973) + 1}" result=""/>`);
    if (ver >= 3) {
      const mono = emit(`<feColorMatrix in="${bands}" type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 ${n(0.8 * tape)}" result=""/>`);
      emit(`<feBlend in="${mono}" in2="${pic}" mode="soft-light" result=""/>`);
    } else {
      const mono = emit(`<feColorMatrix in="${bands}" type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result=""/>`);
      const blended = emit(`<feBlend in="${mono}" in2="${pic}" mode="soft-light" result=""/>`);
      emit(`<feComposite in="${pic}" in2="${blended}" operator="arithmetic" k1="0" k2="${n(1 - 0.8 * tape)}" k3="${n(0.8 * tape)}" k4="0" result=""/>`);
    }
  }
  const tracking = v('tracking');
  if (tracking > 0) {
    const pic = cur;
    // Dropouts: thin horizontal streaks where one row of the noise peaks, re-drawn every frame.
    const noise = emit(`<feTurbulence${tag('tracking-noise')} type="fractalNoise" baseFrequency="${n(0.004 * (1920 / w))} ${n(0.3 * (1080 / h))}" numOctaves="1" seed="${((f * 13) % 9973) + 1}" result=""/>`);
    const peaks = emit(`<feComponentTransfer in="${noise}" result=""><feFuncR type="linear" slope="14" intercept="${n(-14 * (0.74 - 0.04 * tracking))}"/></feComponentTransfer>`);
    const streaks = emit(`<feColorMatrix in="${peaks}" type="matrix" values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 ${n(0.7 * tracking)} 0 0 0 0" result=""/>`);
    const dropped = emit(`<feComposite in="${streaks}" in2="${pic}" operator="over" result=""/>`);
    // Head switching: the bottom rows torn sideways and lifted, jumping a little every frame.
    const band = Math.max(1, (0.012 + 0.025 * tracking) * h);
    const jump = 0.6 + 0.4 * hash(f + 101);
    const torn = emit(`<feOffset${tag('tracking-torn')} in="${dropped}" dx="${n(tracking * 0.03 * w * jump)}" dy="0" x="0" y="${n(h - band)}" width="${n(w)}" height="${n(band)}" result=""/>`);
    const lifted = emit(`<feComponentTransfer in="${torn}" x="0" y="${n(h - band)}" width="${n(w)}" height="${n(band)}" result=""><feFuncR type="linear" slope="0.85" intercept="0.1"/><feFuncG type="linear" slope="0.85" intercept="0.1"/><feFuncB type="linear" slope="0.85" intercept="0.1"/></feComponentTransfer>`);
    emit(`<feComposite in="${lifted}" in2="${dropped}" operator="over" result=""/>`);
  }
  const vignette = v('vignette');
  if (vignette > 0) {
    const pic = cur;
    const inset = 0.08 + 0.1 * vignette;
    const lit = emit(`<feFlood flood-color="#fff" x="${n(w * inset)}" y="${n(h * inset)}" width="${n(w * (1 - 2 * inset))}" height="${n(h * (1 - 2 * inset))}" result=""/>`);
    // A primitive's region defaults to its input's, which would clip the blur to the lit rectangle; spread over the whole frame.
    const soft = emit(`<feGaussianBlur in="${lit}" stdDeviation="${n((0.06 + 0.06 * vignette) * w)}" x="0" y="0" width="${n(w)}" height="${n(h)}" result=""/>`);
    emit(`<feComposite in="${pic}" in2="${soft}" operator="arithmetic" k1="${n(vignette)}" k2="${n(1 - vignette)}" k3="0" k4="0" result=""/>`);
  }
  const leak = v('leak');
  if (leak > 0) {
    const pic = cur;
    const drift = 0.62 + 0.18 * Math.sin(f * 0.011) + 0.05 * Math.sin(f * 0.047);
    const breathe = 0.75 + 0.25 * Math.sin(f * 0.023 + 1);
    if (ver >= 2) {
      // Fogged from the film edge: a wide glow and a hotter, paler core pressed against the right side,
      // sliding up and down the edge as the frames advance.
      const color = hex('leakColor', '#ff7a2a');
      const core = `#${rgb(color).map((c) => Math.round(255 * (c + (1 - c) * 0.55)).toString(16).padStart(2, '0')).join('')}`;
      const top = h * (0.05 + 0.25 * (drift - 0.62) / 0.23);
      const glow = emit(`<feFlood${tag('leak-glow')} flood-color="${color}" x="${n(w * 0.86)}" y="${n(top)}" width="${n(w * 0.4)}" height="${n(h * 0.8)}" result=""/>`);
      const wide = emit(`<feGaussianBlur in="${glow}" stdDeviation="${n(0.11 * w)}" x="0" y="0" width="${n(w)}" height="${n(h)}" result=""/>`);
      const hot = emit(`<feFlood${tag('leak-hot')} flood-color="${core}" x="${n(w * 0.95)}" y="${n(top + h * 0.15)}" width="${n(w * 0.2)}" height="${n(h * 0.5)}" result=""/>`);
      const tight = emit(`<feGaussianBlur in="${hot}" stdDeviation="${n(0.05 * w)}" x="0" y="0" width="${n(w)}" height="${n(h)}" result=""/>`);
      const fog = emit(`<feBlend in="${tight}" in2="${wide}" mode="screen" result=""/>`);
      const faded = emit(`<feComponentTransfer in="${fog}" result=""><feFuncA${tag('leak-alpha')} type="linear" slope="${n(Math.min(1, 1.2 * leak * breathe))}" intercept="0"/></feComponentTransfer>`);
      emit(`<feBlend in="${faded}" in2="${pic}" mode="screen" result=""/>`);
    } else {
      const glow = emit(`<feFlood${tag('leak-glow')} flood-color="${hex('leakColor', '#ff7a2a')}" x="${n(w * drift)}" y="${n(-h * 0.2)}" width="${n(w * 0.3)}" height="${n(h * 1.4)}" result=""/>`);
      const soft = emit(`<feGaussianBlur in="${glow}" stdDeviation="${n(0.09 * w)}" x="0" y="0" width="${n(w)}" height="${n(h)}" result=""/>`);
      const faded = emit(`<feComponentTransfer in="${soft}" result=""><feFuncA${tag('leak-alpha')} type="linear" slope="${n(leak * breathe)}" intercept="0"/></feComponentTransfer>`);
      emit(`<feBlend in="${faded}" in2="${pic}" mode="screen" result=""/>`);
    }
  }
  // Multiply by a soft-edged rectangle on opaque black. A steeper transfer
  // narrows the feather without losing the rounded corners from the blur.
  const roundedWindow = (pic, gateBg, gx, gy, gw, gh, radius, slope, opacity) => {
    const aperture = emit(`<feFlood flood-color="#ffffff" x="${gx}" y="${gy}" width="${gw}" height="${gh}" result=""/>`);
    const opaqueAp = emit(`<feComposite in="${aperture}" in2="${gateBg}" operator="over" result=""/>`);
    const rounded = emit(`<feGaussianBlur in="${opaqueAp}" stdDeviation="${n(radius)}" x="0" y="0" width="${w}" height="${h}" result=""/>`);
    const gateMask = emit(`<feComponentTransfer in="${rounded}" result=""><feFuncR type="linear" slope="${slope}" intercept="${n((1 - slope) / 2)}"/><feFuncG type="linear" slope="${slope}" intercept="${n((1 - slope) / 2)}"/><feFuncB type="linear" slope="${slope}" intercept="${n((1 - slope) / 2)}"/><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>`);
    return emit(`<feComposite in="${pic}" in2="${gateMask}" operator="arithmetic" k1="${n(opacity)}" k2="${n(1 - opacity)}" k3="0" k4="0" result=""/>`);
  };
  const gateBorder = ver >= 3 ? v('gateBorder') : 0;
  if (gateBorder > 0) {
    // Rounded projector gate matte: compositing over opaque black before blurring keeps alpha = 1
    // through the blur and transfer so rounded corners stay smooth and identical in SVG and WebGL2.
    const pic = cur;
    const fmt = look?.gateFormat || 'super8';
    const [mL, mR, mY, rFrac] = fmt === '35mm' ? [0.012, 0.012, 0.016, 0.008]
      : fmt === '16mm' ? [0.024, 0.024, 0.026, 0.013]
        : [0.068, 0.022, 0.032, 0.016];
    const gx = Math.round(w * mL);
    const gy = Math.round(h * mY);
    const gw = Math.max(4, w - gx - Math.round(w * mR));
    const gh = Math.max(4, h - 2 * gy);
    const gateBg = emit(`<feFlood flood-color="#000000" x="0" y="0" width="${w}" height="${h}" result=""/>`);
    const masked = roundedWindow(pic, gateBg, gx, gy, gw, gh, Math.max(1.5, rFrac * w), 3.2, gateBorder);
    if (fmt === 'super8') {
      // Classic Super 8 sprocket perforation window along the left film strip border.
      const px = Math.round(w * 0.016);
      const pw = Math.max(2, Math.round(w * 0.03));
      const py = Math.round(h * 0.39);
      const ph = Math.max(4, Math.round(h * 0.22));
      const perf = emit(`<feFlood flood-color="#f2ebe0" x="${px}" y="${py}" width="${pw}" height="${ph}" result=""/>`);
      const opaquePerf = emit(`<feComposite in="${perf}" in2="${gateBg}" operator="over" result=""/>`);
      const perfBlur = emit(`<feGaussianBlur in="${opaquePerf}" stdDeviation="${n(Math.max(0.8, 0.0035 * w))}" x="0" y="0" width="${w}" height="${h}" result=""/>`);
      const perfShade = emit(`<feComponentTransfer in="${perfBlur}" result=""><feFuncR type="linear" slope="${n(2.4 * gateBorder)}" intercept="${n(-0.8 * gateBorder)}"/><feFuncG type="linear" slope="${n(2.4 * gateBorder)}" intercept="${n(-0.8 * gateBorder)}"/><feFuncB type="linear" slope="${n(2.4 * gateBorder)}" intercept="${n(-0.8 * gateBorder)}"/><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>`);
      emit(`<feBlend in="${perfShade}" in2="${masked}" mode="screen" result=""/>`);
    }
  }

  // Paint one RGB tile with native filter primitives and repeat it across the frame.
  // The generated tile needs no image reference under the composition sandbox.
  const floodRect = (x, y, width, height, color) => emit(
    `<feFlood x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(height)}" flood-color="${color}" result=""/>`,
  );
  const merge = (inputs, bounds = '') => emit(`<feMerge ${bounds}result="">${inputs.map((input) => `<feMergeNode in="${input}"/>`).join('')}</feMerge>`);
  const multiplyTile = (pic, pitchX, pitchY, inputs) => {
    const tile = merge(inputs, `x="0" y="0" width="${pitchX}" height="${pitchY}" `);
    const pattern = emit(`<feTile in="${tile}" x="0" y="0" width="${w}" height="${h}" result=""/>`);
    emit(`<feBlend in="${pattern}" in2="${pic}" mode="multiply" result=""/>`);
  };
  const curvature = v('curvature');
  const tube = v('tubeAperture');
  const bendGlass = () => {
    if (curvature <= 0) return;
    const pic = cur;
    // Build the displacement field from filter primitives. Chromium disables
    // displacement maps derived from SVG image references.
    const axisField = (horizontal) => {
      const span = horizontal ? w : h;
      const bands = 8;
      const strips = Array.from({ length: bands }, (_, i) => {
        const start = n(span * i / bands);
        const size = n(span * (i + 1) / bands) - start;
        const value = Math.round(255 * i / (bands - 1));
        const color = horizontal ? `rgb(${value},0,0)` : `rgb(0,${value},0)`;
        return horizontal ? floodRect(start, 0, size, h, color) : floodRect(0, start, w, size, color);
      });
      const steps = merge(strips);
      const sigma = n(span * 0.05);
      const smooth = emit(`<feGaussianBlur in="${steps}" stdDeviation="${horizontal ? `${sigma} 0` : `0 ${sigma}`}" result=""/>`);
      return emit(`<feComponentTransfer in="${smooth}" result=""><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>`);
    };
    const x = axisField(true);
    const y = axisField(false);
    const vector = emit(`<feBlend in="${x}" in2="${y}" mode="screen" result=""/>`);
    const squared = '1 0.5625 0.25 0.0625 0 0.0625 0.25 0.5625 1';
    const distance = emit(`<feComponentTransfer in="${vector}" result=""><feFuncR type="table" tableValues="${squared}"/><feFuncG type="table" tableValues="${squared}"/></feComponentTransfer>`);
    const magnitude = emit(`<feColorMatrix in="${distance}" type="matrix" values="0.5 0.5 0 0 0 0.5 0.5 0 0 0 0 0 0 0 0 0 0 0 1 0" result=""/>`);
    const field = emit(`<feComposite in="${vector}" in2="${magnitude}" operator="arithmetic" k1="1" k3="-0.5" k4="0.5" result=""/>`);
    const distorted = emit(`<feDisplacementMap in="${pic}" in2="${field}" scale="${n(Math.min(w, h) * curvature * 0.22)}" xChannelSelector="R" yChannelSelector="G" result=""/>`);
    emit(`<feComposite in="${distorted}" in2="bg" operator="over" result=""/>`);
  };
  // Preserve the original flat raster outside tube mode. On glass the
  // phosphors and scanlines follow the same curve as the picture.
  if (tube <= 0) bendGlass();
  // Vignette falloff can leave translucent edges. Keep the white raster
  // tiles from showing through those shadows before the final curvature pass.
  else emit(`<feComposite in="${cur}" in2="bg" operator="over" result=""/>`);
  const glow = v('glow');
  if (glow > 0) {
    const pic = cur;
    const threshold = [0.2126, 0.7152, 0.0722].map((channel) => n(channel * 3)).join(' ');
    const highlights = emit(`<feColorMatrix in="${pic}" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${threshold} 0 -1.95" result=""/>`);
    const light = emit(`<feComposite in="${pic}" in2="${highlights}" operator="in" result=""/>`);
    const bloom = emit(`<feGaussianBlur in="${light}" stdDeviation="${n(0.005 * Math.min(w, h))}" result=""/>`);
    const spread = emit(`<feComponentTransfer in="${bloom}" result=""><feFuncA type="linear" slope="${n(glow)}"/></feComponentTransfer>`);
    emit(`<feBlend in="${spread}" in2="${pic}" mode="screen" result=""/>`);
  }
  const screenTint = hex('screenTint', '#ffffff').toLowerCase();
  if (screenTint !== '#ffffff') {
    const slopes = rgb(screenTint);
    emit(`<feComponentTransfer in="${cur}" result="">${['R', 'G', 'B'].map((c, i) => `<feFunc${c} type="linear" slope="${n(slopes[i])}"/>`).join('')}</feComponentTransfer>`);
  }
  const mask = v('phosphorMask');
  if (mask > 0) {
    // One RGB triplet stays resolvable at small preview sizes.
    const pitch = Math.max(3, Math.round(v('maskScale', 12) * h / 1080));
    const type = look.maskType;
    const stripe = pitch / 3;
    const dim = Math.round(255 * (1 - 0.65 * mask));
    const gap = Math.round(255 * (1 - 0.87 * mask));
    const pic = cur;
    const base = floodRect(0, 0, pitch, pitch, `rgb(${gap},${gap},${gap})`);
    const cells = [0, 1, 2].flatMap((channel) => {
      const color = `rgb(${[0, 1, 2].map((i) => i === channel ? 255 : dim).join(',')})`;
      if (type === 'aperture-grille') return [floodRect(stripe * channel, 0, stripe, pitch, color)];
      const x = stripe * (channel + 0.05);
      const width = stripe * 0.9;
      const height = pitch * (type === 'slot' ? 0.84 : 0.34);
      const y = (pitch - height) / 2;
      const corner = width * (type === 'slot' ? 0.16 : 0.24);
      return [
        floodRect(x, y + corner, width, height - 2 * corner, color),
        floodRect(x + corner, y, width - 2 * corner, height, color),
      ];
    });
    multiplyTile(pic, pitch, pitch, [base, ...cells]);
  }
  const scanlines = v('scanlines');
  if (scanlines > 0) {
    const pitch = Math.max(2, Math.round(v('scanPitch', 4) * h / 1080));
    const dim = Math.round(255 * (1 - 0.7 * scanlines));
    const pic = cur;
    const line = floodRect(0, 0, 1, pitch, '#fff');
    const gap = floodRect(0, 0, 1, Math.floor(pitch / 2), `rgb(${dim},${dim},${dim})`);
    multiplyTile(pic, 1, pitch, [line, gap]);
  }

  // The tube stays fixed over tracking jumps and contains the phosphor glow.
  if (tube > 0) {
    bendGlass();
    const gh = Math.min(h, w * 3 / 4) * 0.82;
    const gw = gh * 4 / 3;
    roundedWindow(cur, 'bg', n((w - gw) / 2), n((h - gh) / 2), n(gw), n(gh), Math.max(0.5, gh * 0.023), 9, tube);
  }

  if (ver >= 2 && parts.length > 2) emit(`<feComposite in="${cur}" in2="SourceGraphic" operator="in" result=""/>`);
  const filter = `<filter id="${id}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB" primitiveUnits="userSpaceOnUse">${parts.join('')}</filter>`;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true" focusable="false"><defs>${filter}</defs></svg>`,
    filter,
    css: `url(#${id})`,
    active: parts.length > 2,
  };
}

const frameHash = (seed) => {
  let x = Math.imul(seed + 0x9e3779b9, 0x85ebca6b) >>> 0;
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35) >>> 0; x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
};

/**
 * Per-frame attribute patches for an annotated exact-mode SVG filter built with
 * `filmLookFilterMarkup(look, { ..., annotate: true })`. Computes only the
 * frame-dependent primitive attributes without rebuilding 256-entry LUT tables
 * or static filter markup.
 */
export function filmLookExactFrameAttributes(look, { frame = 0, width = 1920, height = 1080 } = {}) {
  const attrs = {};
  if (!look || typeof look !== 'object') return attrs;
  const v = (key, neutral = 0) => (Number.isFinite(look[key]) ? look[key] : neutral);
  const n = (value) => String(Number(value.toFixed(4)));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const f = Math.max(0, Math.floor(frame));
  const ver = look.version || 1;

  const weave = v('weave');
  if (weave > 0) {
    const p = f * v('weaveRate', 1);
    const dx = weave * 0.004 * w * (Math.sin(p * 0.37) + 0.6 * Math.sin(p * 1.13)) / 1.6;
    const dy = weave * 0.004 * h * (Math.cos(p * 0.29) + 0.6 * Math.sin(p * 0.91)) / 1.6;
    attrs.weave = { dx: n(dx), dy: n(dy) };
  }

  const flicker = v('flicker');
  const breath = ver >= 3 ? v('breath') : 0;
  if (flicker > 0 || breath > 0) {
    const exposure = v('exposure');
    const contrast = v('contrast');
    const fade = v('fade');
    const warmth = v('warmth');
    const tint = v('tint');
    const at = f * v('flickerRate', 1);
    const i = Math.floor(at);
    const wobble = frameHash(i) + (frameHash(i + 1) - frameHash(i)) * (at - i);
    const bExp = breath > 0 ? (Math.sin(f * 0.067) * 0.55 + Math.sin(f * 0.173 + 1.4) * 0.3 + Math.cos(f * 0.031 + 2.7) * 0.15) * breath : 0;
    const bCon = breath > 0 ? (Math.cos(f * 0.041 + 1.9) * 0.65 + Math.sin(f * 0.119 + 0.3) * 0.35) * breath : 0;
    const bCol = breath > 0 ? (Math.sin(f * 0.053 + 0.8) * 0.6 + Math.cos(f * 0.137 + 2.1) * 0.4) * breath : 0;
    const e = Math.pow(2, exposure + 0.09 * bExp) * (1 + flicker * 0.12 * (wobble * 2 - 1));
    const c = 1 + (contrast + 0.06 * bCon) * 0.8;
    const s = 1 - 0.28 * fade;
    const slope = e * c * s;
    const intercept = s * ((1 - c) / 2) + 0.2 * fade;
    const effWarmth = warmth + 0.08 * bCol;
    const effTint = tint + 0.04 * bCol;
    const r = (1 + 0.18 * effWarmth) * (1 + 0.07 * effTint);
    const g = 1 - 0.15 * effTint;
    const b = (1 - 0.18 * effWarmth) * (1 + 0.07 * effTint);
    attrs['tone-r'] = { slope: n(slope * r), intercept: n(intercept * r) };
    attrs['tone-g'] = { slope: n(slope * g), intercept: n(intercept * g) };
    attrs['tone-b'] = { slope: n(slope * b), intercept: n(intercept * b) };
  }

  const grain = v('grain');
  if (grain > 0) {
    attrs['grain-fine'] = { seed: String((f % 9973) + 1) };
    if (ver >= 3 && v('grainRoughness', 0.45) > 0.05) {
      attrs['grain-clump'] = { seed: String(((f * 3 + 17) % 9973) + 1) };
    }
  }

  const dust = ver >= 3 ? v('dust') : 0;
  if (dust > 0) {
    attrs['dust-white'] = { seed: String(((f * 29 + 131) % 9973) + 1) };
    attrs['dust-dark'] = { seed: String(((f * 41 + 509) % 9973) + 1) };
  }

  const scratches = ver >= 3 ? v('scratches') : 0;
  if (scratches > 0) {
    const slots = Math.min(5, Math.max(1, Math.ceil(scratches * 5)));
    for (let s = 0; s < slots; s++) {
      const life = 7 + s * 4;
      const runId = Math.floor(f / life);
      const activeSlot = frameHash(runId * 97 + s * 313 + 7) <= 0.35 + 0.55 * scratches;
      attrs[`scratch-sel-${s}`] = activeSlot ? { k2: '1', k3: '0' } : { k2: '0', k3: '1' };
      if (!activeSlot) {
        attrs[`scratch-${s}`] = {
          'flood-color': s % 2 === 0 ? '#000000' : '#ffffff',
          x: '0', y: '0', width: '0', height: '0',
        };
        continue;
      }
      const baseX = 0.07 + 0.86 * frameHash(runId * 193 + s * 521 + 19);
      const jitter = (frameHash(f * 13 + s * 71) - 0.5) * 0.004;
      const sx = Math.max(0, Math.min(w - 2, Math.round((baseX + jitter) * w)));
      const sw = Math.max(1, Math.round((0.0008 + 0.0008 * frameHash(runId * 43 + s)) * w));
      const partial = frameHash(runId * 67 + s * 11) > 0.55;
      const sy = partial ? Math.round(frameHash(f * 17 + s * 89) * h * 0.55) : 0;
      const sh = partial ? Math.min(h - sy, Math.max(Math.round(h * 0.25), Math.round((0.3 + 0.55 * frameHash(f * 23 + s * 47)) * h))) : h;
      const strength = Math.min(0.85, (0.28 + 0.52 * frameHash(f * 5 + s * 29)) * scratches);
      const hexL = s % 2 === 0
        ? Math.round(255 * strength).toString(16).padStart(2, '0')
        : Math.round(255 * (1 - strength * 0.85)).toString(16).padStart(2, '0');
      attrs[`scratch-${s}`] = {
        'flood-color': `#${hexL}${hexL}${hexL}`,
        x: String(sx), y: String(sy), width: String(sw), height: String(sh),
      };
    }
  }

  const tape = v('tapeNoise');
  if (tape > 0) attrs.tape = { seed: String(((f * 7) % 9973) + 1) };

  const tracking = v('tracking');
  if (tracking > 0) {
    const jump = 0.6 + 0.4 * frameHash(f + 101);
    attrs['tracking-noise'] = { seed: String(((f * 13) % 9973) + 1) };
    attrs['tracking-torn'] = { dx: n(tracking * 0.03 * w * jump) };
  }

  const leak = v('leak');
  if (leak > 0) {
    const drift = 0.62 + 0.18 * Math.sin(f * 0.011) + 0.05 * Math.sin(f * 0.047);
    const breathe = 0.75 + 0.25 * Math.sin(f * 0.023 + 1);
    if (ver >= 2) {
      const top = h * (0.05 + 0.25 * (drift - 0.62) / 0.23);
      attrs['leak-glow'] = { y: n(top) };
      attrs['leak-hot'] = { y: n(top + h * 0.15) };
      attrs['leak-alpha'] = { slope: n(Math.min(1, 1.2 * leak * breathe)) };
    } else {
      attrs['leak-glow'] = { x: n(w * drift) };
      attrs['leak-alpha'] = { slope: n(leak * breathe) };
    }
  }

  return attrs;
}

/**
 * The look as a PLAYING picture can afford it: no SVG filter, which a browser
 * re-runs over every decoded video frame (the full chain drops a phone's
 * animatic from 30 fps to under 1 after #11215), only what the
 * compositor does for free. The focus, tone and saturation become CSS filter
 * functions on the box holding the picture (`filter`, with the gate weave as
 * its `transform`), and the cast, grain, tape bands, vignette and leak become
 * blended `overlays` in the render's order, each a flat color, a gradient or a
 * tile rasterized once (`image`) and shifted per song frame (`shift`, [0, 1)).
 * The glows, the fringing, the split tone, the dye crossover, the lens fall-off
 * and the tracking strip have no cheap stand-in and are left to the exact filter
 * the paused picture shows; tape softness rides in the round CSS blur. Returns null for a
 * neutral look.
 */
export function filmLookMotionLayers(look, { frame = 0, width = 1920, height = 1080 } = {}) {
  const settings = normalizeFilmLook(look);
  if (!settings || isFilmLookNeutral(settings)) return null;
  return filmLookMotionMarkup(settings, { frame, width, height });
}

// Inlined into the page runtime; all dependencies stay inside this function.
function filmLookMotionMarkup(settings, { frame = 0, width = 1920, height = 1080 } = {}) {
  const FILM_LOOK_TILE_PX = 256;
  const svgDataUrl = (markup) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" ${markup}</svg>`)}`;
  const frameHash = (seed) => {
    let x = Math.imul(seed + 0x9e3779b9, 0x85ebca6b) >>> 0;
    x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35) >>> 0; x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  };
  const hexColor = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback);
  const v = (key) => (Number.isFinite(settings[key]) ? settings[key] : 0);
  const n = (value) => Number(value.toFixed(4));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const f = Math.max(0, Math.floor(frame));
  const filter = [];
  const defocus = v('defocus');
  // CSS blur is round; tape softness and gauge softness ride in it lightly, their nearest compositor stand-ins.
  const blur = Math.pow(defocus, 1.5) * 0.014 * w + v('smear') * 0.002 * w + v('filmResolution') * 0.0008 * w;
  if (blur > 0) filter.push(`blur(${n(blur)}px)`);
  // The render's per-channel transfer v' = slope·v + intercept, as brightness(b) then
  // contrast(k): k·b·v + (1 − k)/2, so k = 1 − 2·intercept and b = slope / k.
  const exposure = v('exposure'); const contrast = v('contrast'); const fade = v('fade'); const flicker = v('flicker'); const breath = v('breath');
  const rate = (key) => (Number.isFinite(settings[key]) ? settings[key] : 1);
  const bExp = breath > 0 ? (Math.sin(f * 0.067) * 0.55 + Math.sin(f * 0.173 + 1.4) * 0.3 + Math.cos(f * 0.031 + 2.7) * 0.15) * breath : 0;
  const bCon = breath > 0 ? (Math.cos(f * 0.041 + 1.9) * 0.65 + Math.sin(f * 0.119 + 0.3) * 0.35) * breath : 0;
  const bCol = breath > 0 ? (Math.sin(f * 0.053 + 0.8) * 0.6 + Math.cos(f * 0.137 + 2.1) * 0.4) * breath : 0;
  const filmStock = v('filmStock');
  const stockType = settings.stockType || 'vision3-250d';
  const stockBw = filmStock > 0 && (stockType === 'trix-bw' || stockType === 'double-x-bw');
  const stockContrast = filmStock > 0 ? ({ 'kodak-2383': 0.12, 'ektachrome-100d': 0.16, 'kodachrome-64': 0.16, 'trix-bw': 0.22, 'double-x-bw': 0.1 }[stockType] || 0) * filmStock : 0;
  if (exposure || contrast || fade || flicker || breath || stockContrast) {
    const at = f * rate('flickerRate');
    const i = Math.floor(at);
    const e = Math.pow(2, exposure + 0.09 * bExp) * (1 + flicker * 0.12 * ((frameHash(i) + (frameHash(i + 1) - frameHash(i)) * (at - i)) * 2 - 1));
    const c = 1 + (contrast + 0.06 * bCon + stockContrast) * 0.8;
    const s = 1 - 0.28 * fade;
    const slope = e * c * s;
    const intercept = s * ((1 - c) / 2) + 0.2 * fade;
    const k = Math.max(0.05, 1 - 2 * intercept);
    filter.push(`brightness(${n(slope / k)})`, `contrast(${n(k)})`);
  }
  const saturation = v('saturation');
  const effSat = stockBw ? Math.max(0, (1 + saturation) * (1 - filmStock)) : Math.max(0, 1 + saturation);
  if (saturation || stockBw) filter.push(`saturate(${n(effSat)})`);
  const weave = v('weave');
  const p = f * rate('weaveRate');
  const transform = weave > 0
    ? `translate(${n(weave * 0.004 * w * (Math.sin(p * 0.37) + 0.6 * Math.sin(p * 1.13)) / 1.6)}px, ${n(weave * 0.004 * h * (Math.cos(p * 0.29) + 0.6 * Math.sin(p * 0.91)) / 1.6)}px)`
    : null;

  const overlays = [];
  const flat = (key, color, opacity, blend) => overlays.push({ key, kind: 'flat', color, opacity: n(opacity), blend });
  // Warmth and tint are per-channel scales in the render; a soft-light wash leans the picture the same way.
  const warmth = v('warmth') + 0.08 * bCol;
  if (warmth) flat('warmth', warmth > 0 ? '#ff9a3c' : '#3c9aff', Math.min(1, Math.abs(warmth) * 0.9), 'soft-light');
  const tint = v('tint') + 0.04 * bCol;
  if (tint) flat('tint', tint > 0 ? '#ff3cff' : '#3cff3c', Math.min(1, Math.abs(tint) * 0.6), 'soft-light');
  const cast = v('cast');
  if (cast > 0) flat('cast', hexColor(settings.castColor, '#b9c04a'), cast, 'soft-light');
  if (filmStock > 0 && !stockBw) {
    const stockWash = { 'vision3-50d': ['#ffd9a8', 0.08], 'vision3-250d': ['#ffc884', 0.14], 'vision3-500t': ['#4e9ec4', 0.14], 'kodak-2383': ['#1d6b70', 0.18], 'ektachrome-100d': ['#62a0ff', 0.14], 'portra-400': ['#ffd2a6', 0.16], 'kodachrome-64': ['#e87a42', 0.16], 'fuji-eterna': ['#4fa382', 0.14] }[stockType];
    if (stockWash) flat('stock', stockWash[0], stockWash[1] * filmStock, 'soft-light');
  }
  const mono = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1';
  const color = '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1';
  const grain = v('grain');
  if (grain > 0) {
    const size = Number.isFinite(settings.grainSize) ? settings.grainSize : 0.35;
    const baseFrequency = Math.min(1.5, (0.95 - 0.7 * size) * (1920 / w));
    const tile = FILM_LOOK_TILE_PX;
    overlays.push({
      key: 'grain', kind: 'tile', size: [tile, tile], opacity: n(grain), blend: 'overlay', shift: [n(frameHash(f)), n(frameHash(f + 1))],
      image: svgDataUrl(`width="${tile}" height="${tile}"><filter id="g" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(baseFrequency)}" numOctaves="2" seed="7" stitchTiles="stitch"/><feColorMatrix type="matrix" values="${settings.grainColor === true ? color : mono}"/></filter><rect width="${tile}" height="${tile}" filter="url(#g)"/>`),
    });
  }
  const dust = v('dust');
  if (dust > 0) {
    const tile = FILM_LOOK_TILE_PX;
    const dFreq = Math.min(0.45, Math.max(0.03, 0.14 * (1920 / w)));
    const wCut = 0.855 - 0.065 * dust;
    overlays.push({
      key: 'dust', kind: 'tile', size: [tile, tile], opacity: n(0.75 * dust), blend: 'screen', shift: [n(frameHash(f * 29 + 131)), n(frameHash(f * 41 + 509))],
      image: svgDataUrl(`width="${tile}" height="${tile}"><filter id="d" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(dFreq)}" numOctaves="2" seed="19" stitchTiles="stitch"/><feComponentTransfer><feFuncR type="linear" slope="32" intercept="${n(-32 * wCut)}"/><feFuncG type="linear" slope="0" intercept="0"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer><feColorMatrix type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1"/></filter><rect width="${tile}" height="${tile}" filter="url(#d)"/>`),
    });
  }
  const scratches = v('scratches');
  if (scratches > 0) {
    const slots = Math.min(3, Math.max(1, Math.ceil(scratches * 3)));
    const lines = [];
    for (let s = 0; s < slots; s++) {
      const runId = Math.floor(f / (7 + s * 4));
      if (frameHash(runId * 97 + s * 313 + 7) > 0.35 + 0.55 * scratches) continue;
      const pct = n((0.07 + 0.86 * frameHash(runId * 193 + s * 521 + 19) + (frameHash(f * 13 + s * 71) - 0.5) * 0.004) * 100);
      const a = n(Math.min(0.75, (0.28 + 0.45 * frameHash(f * 5 + s * 29)) * scratches));
      lines.push(`linear-gradient(to right, transparent ${pct}%, rgba(255,255,255,${a}) ${pct}%, rgba(255,255,255,${a}) calc(${pct}% + 1.5px), transparent calc(${pct}% + 1.5px))`);
    }
    if (lines.length) overlays.push({ key: 'scratches', kind: 'gradient', opacity: 1, blend: 'screen', gradient: lines.join(', ') });
  }
  const tape = v('tapeNoise');
  if (tape > 0) {
    const tileW = Math.round(w);
    const tileH = 128;
    overlays.push({
      key: 'tape', kind: 'tile', size: [tileW, tileH], opacity: n(0.8 * tape), blend: 'soft-light', shift: [0, n(frameHash(f * 7))],
      image: svgDataUrl(`width="${tileW}" height="${tileH}"><filter id="t" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(0.0015 * (1920 / w))} ${n(0.45 * (1080 / h))}" numOctaves="1" seed="11" stitchTiles="stitch"/><feColorMatrix type="matrix" values="${mono}"/></filter><rect width="${tileW}" height="${tileH}" filter="url(#t)"/>`),
    });
  }
  const vignette = v('vignette');
  if (vignette > 0) {
    overlays.push({ key: 'vignette', kind: 'gradient', opacity: 1, blend: 'normal',
      gradient: `radial-gradient(ellipse at center, rgba(0,0,0,0) ${Math.round(58 - 22 * vignette)}%, rgba(0,0,0,${n(vignette)}) 100%)` });
  }
  const leak = v('leak');
  if (leak > 0) {
    const drift = 0.62 + 0.18 * Math.sin(f * 0.011) + 0.05 * Math.sin(f * 0.047);
    const breathe = 0.75 + 0.25 * Math.sin(f * 0.023 + 1);
    const color = hexColor(settings.leakColor, '#ff7a2a');
    overlays.push(settings.version >= 2
      ? { key: 'leak', kind: 'gradient', opacity: n(Math.min(1, 1.2 * leak * breathe)), blend: 'screen',
        gradient: `radial-gradient(ellipse 35% 60% at 100% ${n((0.45 + 0.25 * (drift - 0.62) / 0.23) * 100)}%, ${color} 0%, rgba(0,0,0,0) 75%)` }
      : { key: 'leak', kind: 'gradient', opacity: n(Math.min(1, leak * breathe)), blend: 'screen',
        gradient: `radial-gradient(ellipse 40% 140% at ${n((drift + 0.15) * 100)}% 50%, ${color} 0%, rgba(0,0,0,0) 70%)` });
  }
  const gateBorder = v('gateBorder');
  if (gateBorder > 0) {
    const fmt = settings.gateFormat || 'super8';
    const [mL, mR, mY] = fmt === '35mm' ? [1.2, 1.2, 1.6] : fmt === '16mm' ? [2.4, 2.4, 2.6] : [6.8, 2.2, 3.2];
    const layers = [
      `linear-gradient(to right, #000 0%, #000 ${mL}%, transparent ${mL + 1.2}%)`,
      `linear-gradient(to left, #000 0%, #000 ${mR}%, transparent ${mR + 1.2}%)`,
      `linear-gradient(to bottom, #000 0%, #000 ${mY}%, transparent ${mY + 1.4}%)`,
      `linear-gradient(to top, #000 0%, #000 ${mY}%, transparent ${mY + 1.4}%)`,
    ];
    if (fmt === 'super8') layers.unshift('radial-gradient(ellipse 1.8% 11% at 2.8% 50%, rgba(242,235,224,0.92) 70%, transparent 100%)');
    overlays.push({ key: 'gate', kind: 'gradient', opacity: n(gateBorder), blend: 'normal', gradient: layers.join(', ') });
  }
  return { filter: filter.join(' ') || null, transform, overlays };
}

/**
 * Frame-invariant motion-mode overlay definitions, building `svgDataUrl` tiles
 * for `grain`, `dust` and `tape` once per look and size. Dynamic layers
 * (`warmth`/`tint` when `breath > 0`, `scratches`, `leak`) stay mounted so
 * per-frame updates mutate DOM styles without React re-renders.
 */
export function filmLookMotionStaticLayers(look, { width = 1920, height = 1080 } = {}) {
  const settings = normalizeFilmLook(look);
  if (!settings || isFilmLookNeutral(settings)) return null;
  const FILM_LOOK_TILE_PX = 256;
  const svgDataUrl = (markup) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" ${markup}</svg>`)}`;
  const hexColor = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback);
  const v = (key) => (Number.isFinite(settings[key]) ? settings[key] : 0);
  const n = (value) => Number(value.toFixed(4));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const breath = v('breath');
  const filmStock = v('filmStock');
  const stockType = settings.stockType || 'vision3-250d';
  const stockBw = filmStock > 0 && (stockType === 'trix-bw' || stockType === 'double-x-bw');
  const overlays = [];

  const warmth = v('warmth');
  if (warmth || breath > 0) {
    overlays.push({
      key: 'warmth', kind: 'flat', blend: 'soft-light', dynamic: breath > 0,
      color: warmth >= 0 ? '#ff9a3c' : '#3c9aff',
      opacity: warmth ? n(Math.min(1, Math.abs(warmth) * 0.9)) : 0,
    });
  }
  const tint = v('tint');
  if (tint || breath > 0) {
    overlays.push({
      key: 'tint', kind: 'flat', blend: 'soft-light', dynamic: breath > 0,
      color: tint >= 0 ? '#ff3cff' : '#3cff3c',
      opacity: tint ? n(Math.min(1, Math.abs(tint) * 0.6)) : 0,
    });
  }
  const cast = v('cast');
  if (cast > 0) {
    overlays.push({ key: 'cast', kind: 'flat', color: hexColor(settings.castColor, '#b9c04a'), opacity: n(cast), blend: 'soft-light', dynamic: false });
  }
  if (filmStock > 0 && !stockBw) {
    const stockWash = { 'vision3-50d': ['#ffd9a8', 0.08], 'vision3-250d': ['#ffc884', 0.14], 'vision3-500t': ['#4e9ec4', 0.14], 'kodak-2383': ['#1d6b70', 0.18], 'ektachrome-100d': ['#62a0ff', 0.14], 'portra-400': ['#ffd2a6', 0.16], 'kodachrome-64': ['#e87a42', 0.16], 'fuji-eterna': ['#4fa382', 0.14] }[stockType];
    if (stockWash) overlays.push({ key: 'stock', kind: 'flat', color: stockWash[0], opacity: n(stockWash[1] * filmStock), blend: 'soft-light', dynamic: false });
  }
  const mono = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1';
  const color = '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1';
  const grain = v('grain');
  if (grain > 0) {
    const size = Number.isFinite(settings.grainSize) ? settings.grainSize : 0.35;
    const baseFrequency = Math.min(1.5, (0.95 - 0.7 * size) * (1920 / w));
    const tile = FILM_LOOK_TILE_PX;
    overlays.push({
      key: 'grain', kind: 'tile', size: [tile, tile], opacity: n(grain), blend: 'overlay', dynamic: true,
      image: svgDataUrl(`width="${tile}" height="${tile}"><filter id="g" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(baseFrequency)}" numOctaves="2" seed="7" stitchTiles="stitch"/><feColorMatrix type="matrix" values="${settings.grainColor === true ? color : mono}"/></filter><rect width="${tile}" height="${tile}" filter="url(#g)"/>`),
    });
  }
  const dust = v('dust');
  if (dust > 0) {
    const tile = FILM_LOOK_TILE_PX;
    const dFreq = Math.min(0.45, Math.max(0.03, 0.14 * (1920 / w)));
    const wCut = 0.855 - 0.065 * dust;
    overlays.push({
      key: 'dust', kind: 'tile', size: [tile, tile], opacity: n(0.75 * dust), blend: 'screen', dynamic: true,
      image: svgDataUrl(`width="${tile}" height="${tile}"><filter id="d" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(dFreq)}" numOctaves="2" seed="19" stitchTiles="stitch"/><feComponentTransfer><feFuncR type="linear" slope="32" intercept="${n(-32 * wCut)}"/><feFuncG type="linear" slope="0" intercept="0"/><feFuncB type="linear" slope="0" intercept="0"/></feComponentTransfer><feColorMatrix type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1"/></filter><rect width="${tile}" height="${tile}" filter="url(#d)"/>`),
    });
  }
  if (v('scratches') > 0) {
    overlays.push({ key: 'scratches', kind: 'gradient', opacity: 0, blend: 'screen', gradient: 'none', dynamic: true });
  }
  const tape = v('tapeNoise');
  if (tape > 0) {
    const tileW = Math.round(w);
    const tileH = 128;
    overlays.push({
      key: 'tape', kind: 'tile', size: [tileW, tileH], opacity: n(0.8 * tape), blend: 'soft-light', dynamic: true,
      image: svgDataUrl(`width="${tileW}" height="${tileH}"><filter id="t" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="${n(0.0015 * (1920 / w))} ${n(0.45 * (1080 / h))}" numOctaves="1" seed="11" stitchTiles="stitch"/><feColorMatrix type="matrix" values="${mono}"/></filter><rect width="${tileW}" height="${tileH}" filter="url(#t)"/>`),
    });
  }
  const vignette = v('vignette');
  if (vignette > 0) {
    overlays.push({
      key: 'vignette', kind: 'gradient', opacity: 1, blend: 'normal', dynamic: false,
      gradient: `radial-gradient(ellipse at center, rgba(0,0,0,0) ${Math.round(58 - 22 * vignette)}%, rgba(0,0,0,${n(vignette)}) 100%)`,
    });
  }
  if (v('leak') > 0) {
    overlays.push({ key: 'leak', kind: 'gradient', opacity: 0, blend: 'screen', gradient: 'none', dynamic: true });
  }
  const gateBorder = v('gateBorder');
  if (gateBorder > 0) {
    const fmt = settings.gateFormat || 'super8';
    const [mL, mR, mY] = fmt === '35mm' ? [1.2, 1.2, 1.6] : fmt === '16mm' ? [2.4, 2.4, 2.6] : [6.8, 2.2, 3.2];
    const layers = [
      `linear-gradient(to right, #000 0%, #000 ${mL}%, transparent ${mL + 1.2}%)`,
      `linear-gradient(to left, #000 0%, #000 ${mR}%, transparent ${mR + 1.2}%)`,
      `linear-gradient(to bottom, #000 0%, #000 ${mY}%, transparent ${mY + 1.4}%)`,
      `linear-gradient(to top, #000 0%, #000 ${mY}%, transparent ${mY + 1.4}%)`,
    ];
    if (fmt === 'super8') layers.unshift('radial-gradient(ellipse 1.8% 11% at 2.8% 50%, rgba(242,235,224,0.92) 70%, transparent 100%)');
    overlays.push({ key: 'gate', kind: 'gradient', opacity: n(gateBorder), blend: 'normal', gradient: layers.join(', '), dynamic: false });
  }
  return { overlays };
}

/**
 * Per-frame style values for motion-mode playback (`picture` filter/transform
 * and dynamic overlay patches) without rebuilding `svgDataUrl` tile strings.
 */
export function filmLookMotionFrameStyle(look, { frame = 0, width = 1920, height = 1080 } = {}) {
  const settings = look && typeof look === 'object' ? (look.preset !== undefined ? look : normalizeFilmLook(look)) : null;
  if (!settings) return null;
  const hexColor = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback);
  const v = (key) => (Number.isFinite(settings[key]) ? settings[key] : 0);
  const rate = (key) => (Number.isFinite(settings[key]) ? settings[key] : 1);
  const n = (value) => Number(value.toFixed(4));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const f = Math.max(0, Math.floor(frame));

  const filter = [];
  const defocus = v('defocus');
  const blur = Math.pow(defocus, 1.5) * 0.014 * w + v('smear') * 0.002 * w + v('filmResolution') * 0.0008 * w;
  if (blur > 0) filter.push(`blur(${n(blur)}px)`);

  const exposure = v('exposure');
  const contrast = v('contrast');
  const fade = v('fade');
  const flicker = v('flicker');
  const breath = v('breath');
  const bExp = breath > 0 ? (Math.sin(f * 0.067) * 0.55 + Math.sin(f * 0.173 + 1.4) * 0.3 + Math.cos(f * 0.031 + 2.7) * 0.15) * breath : 0;
  const bCon = breath > 0 ? (Math.cos(f * 0.041 + 1.9) * 0.65 + Math.sin(f * 0.119 + 0.3) * 0.35) * breath : 0;
  const bCol = breath > 0 ? (Math.sin(f * 0.053 + 0.8) * 0.6 + Math.cos(f * 0.137 + 2.1) * 0.4) * breath : 0;
  const filmStock = v('filmStock');
  const stockType = settings.stockType || 'vision3-250d';
  const stockBw = filmStock > 0 && (stockType === 'trix-bw' || stockType === 'double-x-bw');
  const stockContrast = filmStock > 0 ? ({ 'kodak-2383': 0.12, 'ektachrome-100d': 0.16, 'kodachrome-64': 0.16, 'trix-bw': 0.22, 'double-x-bw': 0.1 }[stockType] || 0) * filmStock : 0;
  if (exposure || contrast || fade || flicker || breath || stockContrast) {
    const at = f * rate('flickerRate');
    const i = Math.floor(at);
    const e = Math.pow(2, exposure + 0.09 * bExp) * (1 + flicker * 0.12 * ((frameHash(i) + (frameHash(i + 1) - frameHash(i)) * (at - i)) * 2 - 1));
    const c = 1 + (contrast + 0.06 * bCon + stockContrast) * 0.8;
    const s = 1 - 0.28 * fade;
    const slope = e * c * s;
    const intercept = s * ((1 - c) / 2) + 0.2 * fade;
    const k = Math.max(0.05, 1 - 2 * intercept);
    filter.push(`brightness(${n(slope / k)})`, `contrast(${n(k)})`);
  }
  const saturation = v('saturation');
  const effSat = stockBw ? Math.max(0, (1 + saturation) * (1 - filmStock)) : Math.max(0, 1 + saturation);
  if (saturation || stockBw) filter.push(`saturate(${n(effSat)})`);

  const weave = v('weave');
  const p = f * rate('weaveRate');
  const transform = weave > 0
    ? `translate(${n(weave * 0.004 * w * (Math.sin(p * 0.37) + 0.6 * Math.sin(p * 1.13)) / 1.6)}px, ${n(weave * 0.004 * h * (Math.cos(p * 0.29) + 0.6 * Math.sin(p * 0.91)) / 1.6)}px)`
    : null;

  const overlays = {};
  if (breath > 0) {
    const warmth = v('warmth') + 0.08 * bCol;
    overlays.warmth = {
      color: warmth > 0 ? '#ff9a3c' : '#3c9aff',
      opacity: warmth ? n(Math.min(1, Math.abs(warmth) * 0.9)) : 0,
    };
    const tint = v('tint') + 0.04 * bCol;
    overlays.tint = {
      color: tint > 0 ? '#ff3cff' : '#3cff3c',
      opacity: tint ? n(Math.min(1, Math.abs(tint) * 0.6)) : 0,
    };
  }
  if (v('grain') > 0) overlays.grain = { shift: [n(frameHash(f)), n(frameHash(f + 1))] };
  if (v('dust') > 0) overlays.dust = { shift: [n(frameHash(f * 29 + 131)), n(frameHash(f * 41 + 509))] };
  const scratches = v('scratches');
  if (scratches > 0) {
    const slots = Math.min(3, Math.max(1, Math.ceil(scratches * 3)));
    const lines = [];
    for (let s = 0; s < slots; s++) {
      const runId = Math.floor(f / (7 + s * 4));
      if (frameHash(runId * 97 + s * 313 + 7) > 0.35 + 0.55 * scratches) continue;
      const pct = n((0.07 + 0.86 * frameHash(runId * 193 + s * 521 + 19) + (frameHash(f * 13 + s * 71) - 0.5) * 0.004) * 100);
      const a = n(Math.min(0.75, (0.28 + 0.45 * frameHash(f * 5 + s * 29)) * scratches));
      lines.push(`linear-gradient(to right, transparent ${pct}%, rgba(255,255,255,${a}) ${pct}%, rgba(255,255,255,${a}) calc(${pct}% + 1.5px), transparent calc(${pct}% + 1.5px))`);
    }
    overlays.scratches = lines.length
      ? { opacity: 1, gradient: lines.join(', ') }
      : { opacity: 0, gradient: 'none' };
  }
  if (v('tapeNoise') > 0) overlays.tape = { shift: [0, n(frameHash(f * 7))] };
  const leak = v('leak');
  if (leak > 0) {
    const drift = 0.62 + 0.18 * Math.sin(f * 0.011) + 0.05 * Math.sin(f * 0.047);
    const breathe = 0.75 + 0.25 * Math.sin(f * 0.023 + 1);
    const color = hexColor(settings.leakColor, '#ff7a2a');
    overlays.leak = settings.version >= 2
      ? { opacity: n(Math.min(1, 1.2 * leak * breathe)),
        gradient: `radial-gradient(ellipse 35% 60% at 100% ${n((0.45 + 0.25 * (drift - 0.62) / 0.23) * 100)}%, ${color} 0%, rgba(0,0,0,0) 75%)` }
      : { opacity: n(Math.min(1, leak * breathe)),
        gradient: `radial-gradient(ellipse 40% 140% at ${n((drift + 0.15) * 100)}% 50%, ${color} 0%, rgba(0,0,0,0) 70%)` };
  }

  return { filter: filter.join(' ') || null, transform, overlays };
}

/**
 * A browser script that applies a look to the page it runs in, re-seeding it
 * for every song frame: installed in the composition live preview and in the
 * final render's browser (`Page.addScriptToEvaluateOnNewDocument`) before the
 * document's own scripts. It exposes `window.__portosFilmLook`:
 *
 *   apply(look)   put a (normalized) look on the page, or null to clear it
 *   frame(n)      redraw for song frame n (grain, weave, flicker, leak)
 *   playback(on)  use motion layers during playback when display effects are off
 *   look          the look currently applied
 *
 * `globalThis.portosComposition` is intercepted when the document assigns it so
 * its `seek(t)` sets the frame BEFORE the document paints; the document's own
 * paint wait then covers the filter, and a seek stays one paint. The filter sits
 * on the root element, so it covers every layer the document draws.
 * `opaqueCanvas` flattens active exact finishes on black for standalone preview
 * hosts without browser canvas-color control. No-look pages retain their alpha.
 */
export function filmLookRuntimeSource(look = null, { opaqueCanvas = false } = {}) {
  return `(() => {
  const markup = ${filmLookFilterMarkup.toString()};
  const motion = ${filmLookMotionMarkup.toString()};
  const hasDisplay = ${hasFilmLookDisplay.toString()};
  const ID = 'portos-film-look';
  let look = ${JSON.stringify(normalizeFilmLook(look))};
  let frame = 0;
  let fps = 24;
  let host = null;
  let overlays = null;
  let playing = false;
  let savedTransform = null;
  const clearMotion = (root) => {
    if (overlays) { overlays.remove(); overlays = null; }
    if (savedTransform !== null) { root.style.transform = savedTransform; savedTransform = null; }
  };
  const paintTile = (el, layer, size) => {
    const key = layer.image + ':' + size.width + ':' + size.height;
    if (el._filmLookTileKey === key) return;
    el._filmLookTileKey = key;
    // Rasterize our own SVG filter directly into canvas once. Image URLs are
    // forbidden by the worker's code-only CSP; no image permission is needed.
    const id = 'portos-film-look-tile-' + layer.key;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
    svg.innerHTML = decodeURIComponent(layer.image.slice(layer.image.indexOf(',') + 1))
      .replace(/id="[gtd]"/g, 'id="' + id + '"').replace(/url\\(#(?:g|t|d)\\)/g, 'url(#' + id + ')');
    document.documentElement.appendChild(svg);
    const tile = document.createElement('canvas');
    [tile.width, tile.height] = layer.size;
    const context = tile.getContext('2d');
    context.filter = 'url(#' + id + ')';
    context.fillRect(0, 0, tile.width, tile.height);
    context.filter = 'none';
    svg.remove();
    const canvas = el._filmLookCanvas || document.createElement('canvas');
    canvas.width = Math.ceil(size.width * 2); canvas.height = Math.ceil(size.height * 2);
    canvas.style.cssText = 'width:200%;height:200%;pointer-events:none';
    const paint = canvas.getContext('2d');
    paint.fillStyle = paint.createPattern(tile, 'repeat');
    paint.fillRect(0, 0, canvas.width, canvas.height);
    if (!el._filmLookCanvas) el.appendChild(canvas);
    el._filmLookCanvas = canvas;
  };
  const drawMotion = (root, size) => {
    if (host) { host.remove(); host = null; }
    const built = motion(look, size);
    root.style.filter = built.filter || '';
    if (savedTransform === null) savedTransform = root.style.transform;
    root.style.transform = [savedTransform, built.transform].filter(Boolean).join(' ');
    if (!overlays) {
      overlays = document.createElement('div');
      overlays.dataset.portosFilmLookMotion = '1';
      overlays.setAttribute('aria-hidden', 'true');
      // A stacking context here would make blends see only the overlay group.
      overlays.style.cssText = 'display:contents;pointer-events:none';
    }
    // A root child after body also paints after max-z-index lyrics/title layers.
    if (root.lastElementChild !== overlays) root.appendChild(overlays);
    const keys = new Set(built.overlays.map((layer) => layer.key));
    for (const child of [...overlays.children]) if (!keys.has(child.dataset.filmLookLayer)) child.remove();
    for (const [index, layer] of built.overlays.entries()) {
      let el = [...overlays.children].find((child) => child.dataset.filmLookLayer === layer.key);
      if (!el) { el = document.createElement('div'); el.dataset.filmLookLayer = layer.key; }
      // Each layer blends with the document and all preceding film layers.
      el.style.position = 'fixed'; el.style.pointerEvents = 'none'; el.style.overflow = 'hidden';
      el.style.opacity = layer.opacity; el.style.mixBlendMode = layer.blend;
      el.style.left = '0'; el.style.top = '0';
      el.style.width = '100%'; el.style.height = '100%';
      if (layer.kind === 'flat') el.style.backgroundColor = layer.color;
      if (layer.kind === 'gradient') el.style.backgroundImage = layer.gradient;
      if (layer.kind === 'tile') {
        paintTile(el, layer, size);
        el._filmLookCanvas.style.transform = 'translate(' + (-layer.shift[0] * 50) + '%, ' + (-layer.shift[1] * 50) + '%)';
      }
      el.style.zIndex = '2147483647';
      // A slider can add an earlier layer after later ones already exist.
      if (overlays.children[index] !== el) overlays.insertBefore(el, overlays.children[index] || null);
    }
  };
  const draw = () => {
    const root = document.documentElement;
    if (!root) return;
    const size = { frame, width: root.clientWidth || innerWidth || 1920, height: root.clientHeight || innerHeight || 1080, id: ID };
    if (playing && look && !hasDisplay(look)) { drawMotion(root, size); return; }
    clearMotion(root);
    const built = look ? markup(look, size) : null;
    if (!built || !built.active) {
      if (host) { host.remove(); host = null; }
      root.style.filter = '';
      return;
    }
    if (!host) {
      host = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      host.setAttribute('width', '0'); host.setAttribute('height', '0'); host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
      host.dataset.portosFilmLook = '1';
      (document.body || root).appendChild(host);
    } else if (!host.isConnected) (document.body || root).appendChild(host);
    const source = '<defs>' + built.filter + '</defs>';
    if (host._filmLookSource !== source) {
      host.innerHTML = source;
      host._filmLookSource = source;

      // A standalone preview cannot set the browser canvas color through CDP.
      // Flatten the finished image over black, outside all look operations.
      if (${opaqueCanvas}) {
        const filter = host.querySelector('filter');
        const output = filter.lastElementChild.getAttribute('result');
        filter.insertAdjacentHTML('beforeend', '<feFlood flood-color="#000" result="portos-preview-base"/>'
          + '<feComposite in="' + output + '" in2="portos-preview-base" operator="over"/>');
      }
    }
    if (root.style.filter !== built.css) root.style.filter = built.css;
  };
  const api = {
    apply(next) { look = next && typeof next === 'object' ? next : null; draw(); },
    playback(value) { const next = value === true; if (next !== playing) { playing = next; draw(); } },
    frame(n) { const next = Math.max(0, Math.floor(Number(n) || 0)); if (next !== frame || (!host && !overlays)) { frame = next; if (look) draw(); } },
    get look() { return look; },
  };
  Object.defineProperty(window, '__portosFilmLook', { value: api, configurable: false, writable: false });
  // Wrap the document's seek so the filter is re-seeded for the frame before the document paints it.
  let composition;
  const wrap = (c) => {
    if (!c || typeof c !== 'object' || typeof c.seek !== 'function' || c.__portosFilmLookWrapped) return c;
    const seek = c.seek;
    const wrapped = function(t, ...rest) {
      fps = Number(c.fps) > 0 ? Number(c.fps) : fps;
      api.frame(Math.round((Number(t) || 0) * fps));
      return seek.call(this, t, ...rest);
    };
    try { Object.defineProperty(c, 'seek', { value: wrapped, configurable: true, writable: true }); Object.defineProperty(c, '__portosFilmLookWrapped', { value: true }); }
    catch { return Object.assign(Object.create(c), { seek: wrapped, __portosFilmLookWrapped: true }); }
    return c;
  };
  Object.defineProperty(globalThis, 'portosComposition', { configurable: true, enumerable: true,
    get() { return composition; }, set(value) { composition = wrap(value); } });
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', draw, { once: true }); else draw();
  addEventListener('resize', () => { if (look) draw(); });
})();`;
}
