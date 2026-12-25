// Studio lighting lab: the pure model behind the lighting mode in the GLB viewer.
//
// A *setup* is a plain, JSON-safe description of a lighting rig around the
// model: a list of lights placed by angle around the subject, plus the ambient
// fill, environment (HDRI) strength, backdrop colour, exposure and a
// monochrome display flag. Positions are stored as angles and a distance in
// subject radii, never world units, so one setup lights a 2 cm prop and a
// 20 m creature the same way.
//
// Angles: azimuth 0° is in front of the subject (the default camera side, +Z),
// positive azimuth swings toward the viewer's right (+X), ±180° is behind.
// Elevation 0° is level with the subject's centre, +90° is straight above.

export const STUDIO_LIGHTING_VERSION = 1;
export const MAX_STUDIO_LIGHTS = 6;
export const KELVIN_MIN = 1500;
export const KELVIN_MAX = 12000;

/** How far behind the subject's centre the backdrop wall stands, in subject radii. */
export const BACKDROP_DISTANCE = 6;

export const LIGHT_ROLES = ['key', 'fill', 'rim', 'background', 'accent'];

export const LIGHT_ROLE_INFO = {
  key: {
    label: 'Key',
    text: 'The main light. It sets the direction of the shadows and decides which side of the model is lit. Place it first, then build everything else around it.',
  },
  fill: {
    label: 'Fill',
    text: 'A softer, weaker light on the shadow side. It does not cast its own strong shadows; it controls how dark the shadows get. Less fill means more drama.',
  },
  rim: {
    label: 'Rim / back',
    text: 'A light behind the subject that draws a bright edge along its outline. It separates the model from the background, which matters most on dark or busy backdrops.',
  },
  background: {
    label: 'Background',
    text: 'A light aimed at the backdrop instead of the model. It creates pools, gradients or halos behind the subject and sets the mood of the shot.',
  },
  accent: {
    label: 'Accent',
    text: 'An extra light, often coloured, used for style: a neon strip, a practical lamp in the scene, or a second edge colour in a music video.',
  },
};

export const LIGHT_LIMITS = {
  intensity: [0, 10],
  kelvin: [KELVIN_MIN, KELVIN_MAX],
  azimuth: [-180, 180],
  elevation: [-90, 90],
  distance: [1.2, 8],
  softness: [0, 1],
  beam: [5, 80],
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

const clamp = (value, [min, max], fallback) => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
};

const round = (value, places = 3) => Number(value.toFixed(places));

/**
 * Approximate black-body colour for a colour temperature in Kelvin, as sRGB
 * 0–255 channels (the Tanner Helland fit, widely used for preview tints).
 * ~1800 K is candlelight orange, ~3200 K tungsten, ~5600 K daylight,
 * ~10000 K shade blue.
 */
export function kelvinToRgb(kelvin) {
  const k = clamp(kelvin, [1000, 40000], 6500) / 100;
  let r;
  let g;
  let b;
  if (k <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(k) - 161.1195681661;
  } else {
    r = 329.698727446 * (k - 60) ** -0.1332047592;
    g = 288.1221695283 * (k - 60) ** -0.0755148492;
  }
  if (k >= 66) b = 255;
  else if (k <= 19) b = 0;
  else b = 138.5177312231 * Math.log(k - 10) - 305.0447927307;
  const channel = (value) => Math.round(Math.min(255, Math.max(0, value)));
  return { r: channel(r), g: channel(g), b: channel(b) };
}

/** `kelvinToRgb` as a `#rrggbb` string, for swatches and colour inputs. */
export function kelvinToHex(kelvin) {
  const { r, g, b } = kelvinToRgb(kelvin);
  return `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * World position of a light placed `distance` subject-radii from `center`.
 * Returns `[x, y, z]`.
 */
export function lightPosition({ azimuth = 0, elevation = 0, distance = 3 }, center = [0, 0, 0], radius = 1) {
  const az = (azimuth * Math.PI) / 180;
  const el = (elevation * Math.PI) / 180;
  const d = Math.max(distance, 0.01) * (radius || 1);
  return [
    center[0] + Math.sin(az) * Math.cos(el) * d,
    center[1] + Math.sin(el) * d,
    center[2] + Math.cos(az) * Math.cos(el) * d,
  ];
}

/** Where a light points: the subject centre, or a spot on the backdrop behind it for background lights. */
export function lightTarget(light, center = [0, 0, 0], radius = 1) {
  if (light?.aim !== 'backdrop') return [...center];
  // Past the light, which stands behind the subject, onto the backdrop wall.
  // Level with the light, so the beam runs straight back onto the wall behind
  // the subject rather than down onto the floor.
  const y = lightPosition(light, center, radius || 1)[1];
  return [center[0], y, center[2] - (radius || 1) * BACKDROP_DISTANCE];
}

/**
 * Spot-light cone half-angle (radians) and penumbra for a softness 0–1 and an
 * optional beam width in degrees. A soft source spills wider and fades out
 * gradually; a hard source is a tighter cone with a crisp edge.
 */
export function spotShape(softness = 0.5, beam) {
  const soft = clamp(softness, [0, 1], 0.5);
  const degrees = beam == null ? 28 + soft * 27 : clamp(beam, LIGHT_LIMITS.beam, 40);
  return { angle: (degrees * Math.PI) / 180, penumbra: 0.15 + soft * 0.85 };
}

/** Shadow blur radius (shadow-map texels) for a softness 0–1. */
export function shadowSoftnessRadius(softness = 0.5) {
  return 1 + clamp(softness, [0, 1], 0.5) * 14;
}

/**
 * SpotLight intensity (candela) for a 0–10 power at `distance` world units.
 * Spot lights fall off with the square of distance, so scaling by distance²
 * keeps a setup's look the same whatever the model's size.
 */
export function spotIntensity(power, distance) {
  return Math.max(0, power) * distance * distance * 1.6;
}

let lightCounter = 0;
export const newLightId = () => {
  lightCounter += 1;
  return `light-${Date.now().toString(36)}-${lightCounter.toString(36)}`;
};

/** A light with every field filled in and clamped. */
export function normalizeLight(input = {}, index = 0) {
  const role = LIGHT_ROLES.includes(input.role) ? input.role : 'accent';
  const gel = typeof input.gel === 'string' && HEX_COLOR.test(input.gel) ? input.gel.toLowerCase() : null;
  return {
    id: typeof input.id === 'string' && input.id ? input.id.slice(0, 64) : `light-${index + 1}`,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 40) : `Light ${index + 1}`,
    role,
    on: input.on !== false,
    intensity: round(clamp(input.intensity, LIGHT_LIMITS.intensity, 3)),
    kelvin: Math.round(clamp(input.kelvin, LIGHT_LIMITS.kelvin, 5600)),
    gel,
    azimuth: round(clamp(input.azimuth, LIGHT_LIMITS.azimuth, 0), 1),
    elevation: round(clamp(input.elevation, LIGHT_LIMITS.elevation, 0), 1),
    distance: round(clamp(input.distance, LIGHT_LIMITS.distance, 3), 2),
    softness: round(clamp(input.softness, LIGHT_LIMITS.softness, 0.5), 2),
    beam: input.beam == null ? null : round(clamp(input.beam, LIGHT_LIMITS.beam, 40), 1),
    aim: input.aim === 'backdrop' ? 'backdrop' : 'subject',
  };
}

const light = (fields) => normalizeLight(fields);

/** A setup with every field filled in and clamped, and at most `MAX_STUDIO_LIGHTS` lights. */
export function normalizeSetup(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const lights = Array.isArray(source.lights) ? source.lights.slice(0, MAX_STUDIO_LIGHTS) : [];
  const seen = new Set();
  return {
    version: STUDIO_LIGHTING_VERSION,
    presetId: typeof source.presetId === 'string' ? source.presetId.slice(0, 64) : null,
    monochrome: source.monochrome === true,
    exposure: round(clamp(source.exposure, [0.2, 3], 1), 2),
    ambient: round(clamp(source.ambient, [0, 2], 0.05), 2),
    environment: round(clamp(source.environment, [0, 2], 0.1), 2),
    background: typeof source.background === 'string' && HEX_COLOR.test(source.background) ? source.background.toLowerCase() : '#1a1a1e',
    backdrop: source.backdrop !== false,
    lights: lights.map((entry, index) => {
      const normalized = normalizeLight(entry ?? {}, index);
      if (seen.has(normalized.id)) normalized.id = `${normalized.id}-${index + 1}`;
      seen.add(normalized.id);
      return normalized;
    }),
  };
}

export const cloneSetup = (setup) => normalizeSetup(JSON.parse(JSON.stringify(setup ?? {})));

/** JSON for a setup, with normalized fields so equal setups serialize equally. */
export function serializeSetup(setup) {
  return JSON.stringify(normalizeSetup(setup));
}

/** Parses a serialized setup; returns null for anything that is not a setup object. */
export function parseSetup(text) {
  let data = text;
  if (typeof text === 'string') {
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.lights)) return null;
  return normalizeSetup(data);
}

/** True when two setups describe the same lighting (ignoring which preset they started from). */
export function sameLighting(a, b) {
  if (!a || !b) return false;
  const strip = (setup) => JSON.stringify({ ...normalizeSetup(setup), presetId: null });
  return strip(a) === strip(b);
}

const preset = (id, name, category, learn, setup) => ({
  id,
  name,
  category,
  learn,
  setup: normalizeSetup({ ...setup, presetId: id }),
});

export const STUDIO_PRESETS = [
  preset('studio', 'Studio default', 'Essentials', {
    summary: 'A balanced, neutral starting point: a soft key from the front-left, a gentle fill and a faint rim.',
    watch: 'Use it to judge a model\'s materials and colours before you stylize the lighting.',
    use: 'Turntables, asset reviews and any shot where the model itself, not the mood, is the subject.',
  }, {
    background: '#2a2a2e',
    ambient: 0.08,
    environment: 0.25,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -35, elevation: 30, distance: 3, intensity: 3.2, softness: 0.7, kelvin: 5600 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 45, elevation: 10, distance: 3.5, intensity: 1.1, softness: 0.9, kelvin: 6000 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 160, elevation: 35, distance: 3, intensity: 1.6, softness: 0.4, kelvin: 6500 }),
    ],
  }),
  preset('three-point', 'Three-point', 'Essentials', {
    summary: 'The classic rig: a key at about 45° to one side and above, a fill on the opposite side, and a rim from behind.',
    watch: 'The key shapes the form, the fill opens the shadows, and the rim separates the outline from the background.',
    use: 'Dialogue scenes, interviews and music-video performance shots where the subject must read clearly.',
  }, {
    background: '#1c1d22',
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -45, elevation: 35, distance: 3, intensity: 3.6, softness: 0.55, kelvin: 5400 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 40, elevation: 8, distance: 3.5, intensity: 1.2, softness: 0.9, kelvin: 5800 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 150, elevation: 40, distance: 3, intensity: 2.6, softness: 0.3, kelvin: 6500 }),
    ],
  }),
  preset('rembrandt', 'Rembrandt', 'Portrait', {
    summary: 'A key about 45° to the side and high, so the shadow of the nose meets the cheek shadow.',
    watch: 'Look for a small triangle of light on the shadow-side cheek, just under the eye.',
    use: 'Character moments, moody verses and dramatic portraits that still keep both eyes readable.',
  }, {
    background: '#17130f',
    ambient: 0.03,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -50, elevation: 45, distance: 3, intensity: 3.8, softness: 0.35, kelvin: 4200 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 50, elevation: 5, distance: 4, intensity: 0.35, softness: 0.9, kelvin: 5600 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 145, elevation: 30, distance: 3, intensity: 1.2, softness: 0.4, kelvin: 5000 }),
    ],
  }),
  preset('butterfly', 'Butterfly / Paramount', 'Portrait', {
    summary: 'A soft key high and straight in front, named for the butterfly-shaped shadow it drops under the nose.',
    watch: 'Shadows fall straight down, so the subject looks symmetrical. A fill from below lifts the chin shadow.',
    use: 'Glamour shots, beauty close-ups and polished chorus shots of a performer facing camera.',
  }, {
    background: '#26242a',
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: 0, elevation: 55, distance: 2.8, intensity: 3.8, softness: 0.8, kelvin: 5600 }),
      light({ id: 'fill', name: 'Lower fill', role: 'fill', azimuth: 0, elevation: -25, distance: 3, intensity: 1, softness: 1, kelvin: 5600 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 170, elevation: 35, distance: 3, intensity: 1.4, softness: 0.4, kelvin: 6500 }),
    ],
  }),
  preset('split', 'Split', 'Portrait', {
    summary: 'A key at 90° to the side lights one half of the subject and leaves the other half in shadow.',
    watch: 'Move the key forward to bring the far side back into view; move it back and the subject divides cleanly in two.',
    use: 'Conflict, duality and reveals, or a stark cutaway in a music video.',
  }, {
    background: '#101014',
    ambient: 0.02,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -90, elevation: 10, distance: 3, intensity: 4, softness: 0.3, kelvin: 5200 }),
    ],
  }),
  preset('loop', 'Loop', 'Portrait', {
    summary: 'A key about 30–45° to the side and slightly above, so the nose casts a small loop-shaped shadow toward the cheek.',
    watch: 'The loop should not touch the cheek shadow. If it does, the key is too far to the side and heading toward Rembrandt.',
    use: 'A flattering, natural everyday portrait look for singers and actors.',
  }, {
    background: '#22201f',
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -32, elevation: 28, distance: 3, intensity: 3.6, softness: 0.5, kelvin: 5200 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 35, elevation: 5, distance: 3.5, intensity: 0.9, softness: 0.9, kelvin: 5600 }),
    ],
  }),
  preset('high-key', 'High key', 'Portrait', {
    summary: 'Bright, even light with strong fill and a light backdrop, so there are few dark shadows.',
    watch: 'Keep a soft shadow under the chin so the form does not go flat.',
    use: 'Comedy, commercials, upbeat pop videos and dreamy flashbacks.',
  }, {
    background: '#d9d9dc',
    ambient: 0.35,
    environment: 0.4,
    exposure: 1.1,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -20, elevation: 30, distance: 3, intensity: 3, softness: 0.95, kelvin: 5800 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 25, elevation: 15, distance: 3, intensity: 2.4, softness: 1, kelvin: 5800 }),
      light({ id: 'backdrop', name: 'Backdrop', role: 'background', azimuth: 180, elevation: 10, distance: 3.5, intensity: 3, softness: 1, kelvin: 6000, aim: 'backdrop', beam: 70 }),
    ],
  }),
  preset('low-key', 'Low key / noir', 'Cinema', {
    summary: 'A hard key from the side, almost no fill, and deep shadows. Most of the frame stays dark.',
    watch: 'Let the shadows hide part of the subject; a narrow rim keeps the outline from disappearing.',
    use: 'Thrillers, film noir, tense bridges and night scenes.',
  }, {
    background: '#070709',
    ambient: 0.01,
    environment: 0.03,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -65, elevation: 40, distance: 3, intensity: 4.2, softness: 0.1, kelvin: 4800, beam: 35 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 155, elevation: 25, distance: 3, intensity: 1.8, softness: 0.2, kelvin: 7000 }),
    ],
  }),
  preset('rim', 'Rim / edge', 'Essentials', {
    summary: 'Two lights from behind trace a bright outline on both sides while the front stays dark.',
    watch: 'Swing a rim further behind the subject and only the outer edge glows; bring it forward and it wraps onto the side.',
    use: 'Hero reveals, mysterious entrances, dance shots and title cards.',
  }, {
    background: '#0b0b10',
    ambient: 0.01,
    environment: 0.02,
    lights: [
      light({ id: 'rim-left', name: 'Left rim', role: 'rim', azimuth: -140, elevation: 20, distance: 3, intensity: 4.5, softness: 0.25, kelvin: 6500 }),
      light({ id: 'rim-right', name: 'Right rim', role: 'rim', azimuth: 140, elevation: 20, distance: 3, intensity: 4.5, softness: 0.25, kelvin: 6500 }),
    ],
  }),
  preset('silhouette', 'Silhouette', 'Essentials', {
    summary: 'Only the backdrop is lit, so the subject reads as a dark shape against a bright background.',
    watch: 'Widen the background beam to brighten more of the backdrop, or narrow it for a halo behind the subject.',
    use: 'Anonymous figures, sunset shots and transitions between scenes.',
  }, {
    background: '#c9c4bc',
    ambient: 0,
    environment: 0,
    lights: [
      light({ id: 'backdrop', name: 'Backdrop', role: 'background', azimuth: 180, elevation: 5, distance: 4, intensity: 4, softness: 0.8, kelvin: 5000, aim: 'backdrop', beam: 55 }),
    ],
  }),
  preset('monochrome', 'Monochrome', 'Essentials', {
    summary: 'A three-point setup shown without colour, so you judge only brightness, contrast and shadow shape.',
    watch: 'Without colour, weak separation between subject and background becomes obvious.',
    use: 'Checking contrast and tonal balance before adding coloured gels, and black-and-white looks.',
  }, {
    monochrome: true,
    background: '#1c1d22',
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -45, elevation: 35, distance: 3, intensity: 3.6, softness: 0.45, kelvin: 5400 }),
      light({ id: 'fill', name: 'Fill', role: 'fill', azimuth: 40, elevation: 8, distance: 3.5, intensity: 0.9, softness: 0.9, kelvin: 5800 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 150, elevation: 40, distance: 3, intensity: 2.8, softness: 0.3, kelvin: 6500 }),
    ],
  }),
  preset('clamshell', 'Clamshell', 'Portrait', {
    summary: 'A soft key above the camera and a fill just below it, both on the camera axis.',
    watch: 'The lower light fills the eye sockets and the shadow under the chin.',
    use: 'Beauty and fashion close-ups, and clean vocal shots.',
  }, {
    background: '#2b2826',
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: 0, elevation: 45, distance: 2.8, intensity: 3.4, softness: 0.85, kelvin: 5400 }),
      light({ id: 'fill', name: 'Lower fill', role: 'fill', azimuth: 0, elevation: -30, distance: 2.8, intensity: 1.6, softness: 1, kelvin: 5400 }),
    ],
  }),
  preset('golden-hour', 'Golden hour', 'Colour', {
    summary: 'A low, warm key from the side like a setting sun, with a cool, weak fill suggesting open sky.',
    watch: 'Lower the key further and the light skims across the surface, bringing out texture.',
    use: 'Nostalgic or romantic scenes, outdoor music-video looks and warm endings.',
  }, {
    background: '#3a2620',
    ambient: 0.04,
    lights: [
      light({ id: 'key', name: 'Sun', role: 'key', azimuth: -75, elevation: 6, distance: 4, intensity: 4.2, softness: 0.25, kelvin: 3000 }),
      light({ id: 'fill', name: 'Sky fill', role: 'fill', azimuth: 60, elevation: 25, distance: 4, intensity: 0.7, softness: 1, kelvin: 9000 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: -150, elevation: 15, distance: 3, intensity: 2.2, softness: 0.3, kelvin: 3400 }),
    ],
  }),
  preset('moonlight', 'Moonlight', 'Colour', {
    summary: 'A high, cool blue key with a brighter cool rim, and very little fill.',
    watch: 'Keep the blue subtle; too much saturation reads as a gel rather than night.',
    use: 'Night exteriors, dream sequences and quiet, lonely scenes.',
  }, {
    background: '#080b16',
    ambient: 0.03,
    environment: 0.05,
    lights: [
      light({ id: 'key', name: 'Moon', role: 'key', azimuth: -55, elevation: 60, distance: 4, intensity: 3, softness: 0.3, kelvin: 10000 }),
      light({ id: 'rim', name: 'Rim', role: 'rim', azimuth: 150, elevation: 30, distance: 3, intensity: 2.4, softness: 0.3, kelvin: 11000 }),
    ],
  }),
  preset('neon', 'Neon colour', 'Colour', {
    summary: 'Two saturated edge lights in contrasting colours, with a dim cool key in front.',
    watch: 'Where the two colours overlap they mix. Solo each light to see what it adds.',
    use: 'Music videos, club and city-night scenes, synthwave and stylized performance shots.',
  }, {
    background: '#0d0716',
    ambient: 0.02,
    environment: 0.04,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -15, elevation: 15, distance: 3, intensity: 0.9, softness: 0.8, kelvin: 6500 }),
      light({ id: 'edge-left', name: 'Cyan edge', role: 'accent', azimuth: -125, elevation: 10, distance: 3, intensity: 5, softness: 0.35, gel: '#08d4ff' }),
      light({ id: 'edge-right', name: 'Magenta edge', role: 'accent', azimuth: 125, elevation: 10, distance: 3, intensity: 5, softness: 0.35, gel: '#ff2d95' }),
    ],
  }),
  preset('underlight', 'Underlight', 'Cinema', {
    summary: 'A key from below throws shadows upward, the opposite of natural light.',
    watch: 'Raise the light past chin level and the familiar downward shadows return.',
    use: 'Horror, unease, campfire stories and unnatural or supernatural moments.',
  }, {
    background: '#0c0d0c',
    ambient: 0.02,
    lights: [
      light({ id: 'key', name: 'Key', role: 'key', azimuth: -10, elevation: -40, distance: 2.5, intensity: 3.6, softness: 0.4, kelvin: 4500 }),
    ],
  }),
];

export const DEFAULT_PRESET_ID = 'studio';

export const getPreset = (id) => STUDIO_PRESETS.find((entry) => entry.id === id) ?? null;

/** A fresh copy of a preset's setup (the studio default for an unknown id). */
export function presetSetup(id) {
  const found = getPreset(id) ?? getPreset(DEFAULT_PRESET_ID);
  return cloneSetup(found.setup);
}

/** A new light placed in a free-ish spot, for the Add light button. */
export function createStudioLight(existing = []) {
  const index = existing.length;
  const spots = [30, -30, 120, -120, 0, 180];
  return normalizeLight({
    id: newLightId(),
    name: `Light ${index + 1}`,
    role: index === 0 ? 'key' : 'accent',
    azimuth: spots[index % spots.length],
    elevation: 25,
    intensity: 2.5,
  }, index);
}
