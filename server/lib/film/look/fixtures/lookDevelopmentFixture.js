// Shared look-development fixture (#25119): a cool exterior reference and a warm interior take. The
// server plan tests, the route test, the skill examples and both editors' tests read this one copy so
// their values can be compared.

export const COOL_EXTERIOR_PALETTE = Object.freeze([
  { hex: '#9fb4c8', share: 0.45 },
  { hex: '#d8e4ee', share: 0.25 },
  { hex: '#2c3a48', share: 0.3 },
]);

export const WARM_INTERIOR_PALETTE = Object.freeze([
  { hex: '#c88a4e', share: 0.4 },
  { hex: '#f2c98a', share: 0.2 },
  { hex: '#3a2416', share: 0.4 },
]);

/** A mocked vision answer for the pair, including content the plan must refuse to carry. */
export const COOL_EXTERIOR_VISION = Object.freeze({
  reference: {
    axes: {
      lightDirection: 'high camera-left overcast sky',
      lightSoftness: 'very soft, wrapping',
      highlightResponse: 'gentle roll-off, no clipping in the sky',
      shadowResponse: 'open, cool shadows',
      exposurePriority: 'the sky and skin',
      opticalTexture: 'fine grain, slight diffusion',
      atmosphere: 'light haze over the street around the red-haired violinist',
    },
    timeOfDay: 'overcast afternoon',
    elements: ['overcast sky', 'wet street', 'shop window'],
    scenery: ['open sky', 'snow on the street'],
    subjects: ['red-haired violinist'],
    props: ['brass music stand'],
    framing: 'wide low-angle two-shot',
  },
  source: {
    axes: {
      lightDirection: 'low camera-right table lamp',
      lightSoftness: 'hard',
      atmosphere: 'clean',
    },
    timeOfDay: 'night',
    elements: ['table lamp', 'window', 'plaster wall'],
  },
  suggestions: [
    { element: 'window', change: 'Let cool daylight through the window become the key.', kind: 'light' },
    { element: 'table lamp', change: 'Dim the table lamp to a small warm accent.', kind: 'light' },
    { element: 'snow', change: 'Add snow outside to match the reference.', kind: 'scenery' },
    { element: 'neon sign', change: 'Hang a neon sign for a cool rim.', kind: 'light' },
  ],
  texture: { grain: 0.3, diffusion: 0.2 },
});

/** The preview body the skill documents for the pair in manual mode. */
export const MANUAL_PREVIEW_BODY = Object.freeze({
  mode: 'manual',
  reference: { kind: 'image', filename: 'reference-exterior.png' },
  source: { kind: 'image', filename: 'take-interior.png' },
  manual: {
    reference: { lightDirection: 'high camera-left overcast sky', lightSoftness: 'very soft' },
    sourceElements: ['table lamp', 'window'],
  },
  scope: { kind: 'shot', sceneId: 'shot-3' },
});
