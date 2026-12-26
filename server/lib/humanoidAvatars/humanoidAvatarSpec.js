/**
 * License-clean parametric humanoid avatar specification, presets, validation,
 * and deterministic natural-language instruction parser.
 *
 * Shared across server build pipelines (procedural MIT base + future Phase 2
 * Blender MakeHuman/MPFB2 CC0 backend) and client editor UI.
 */

export const AVATAR_SPEC_VERSION = 1;
export const isHumanoidAvatarId = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id);

export const AVATAR_STYLES = Object.freeze(['realistic', 'stylized']);
export const AVATAR_PRESENTATIONS = Object.freeze(['neutral', 'feminine', 'masculine']);
export const HAIR_STYLES = Object.freeze(['short', 'medium', 'long', 'bob', 'buzz', 'afro', 'ponytail', 'bald']);
export const TOP_OUTFITS = Object.freeze(['jacket', 'leather_jacket', 'tee', 'hoodie', 'suit', 'dress', 'jumpsuit']);
export const BOTTOM_OUTFITS = Object.freeze(['jeans', 'trousers', 'skirt', 'shorts', 'none']);
export const FOOTWEAR_STYLES = Object.freeze(['boots', 'sneakers', 'shoes']);
export const AVATAR_BACKENDS = Object.freeze(['auto', 'mhr', 'procedural', 'mpfb2', 'metahuman', 'makehuman']);

export const METAHUMAN_LICENSE_LABEL = 'Unreal Engine EULA (MetaHuman)';
export const METAHUMAN_LICENSE_NOTICE = 'Created with MetaHuman (Epic). Use under the Unreal Engine EULA; not for AI training.';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const pickEnum = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

const pickColor = (value, fallback) => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = trimmed.toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
};

const cleanOptionalString = (value, maxLen = 512) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
};

export const DEFAULT_AVATAR_SPEC = Object.freeze({
  version: AVATAR_SPEC_VERSION,
  name: 'Untitled Avatar',
  style: 'realistic',
  castIngredientId: null,
  referenceImageUrl: null,
  body: Object.freeze({
    heightCm: 172,
    build: 0.5,
    age: 32,
    shoulders: 0.5,
    waist: 0.5,
    hips: 0.5,
    limbLength: 0.5,
    presentation: 'neutral',
  }),
  face: Object.freeze({
    jawWidth: 0.5,
    browDepth: 0.5,
    noseLength: 0.5,
    cheekbones: 0.5,
    eyeSize: 0.5,
    eyeColor: '#4b6b8a',
  }),
  skin: Object.freeze({
    tone: '#d8a98a',
    roughness: 0.58,
  }),
  hair: Object.freeze({
    style: 'short',
    color: '#2c221e',
    volume: 0.5,
  }),
  outfit: Object.freeze({
    top: 'jacket',
    topColor: '#262930',
    bottom: 'jeans',
    bottomColor: '#2a3b52',
    footwear: 'boots',
    footwearColor: '#1f1d1c',
  }),
});

export function normalizeAvatarSpec(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const body = src.body && typeof src.body === 'object' ? src.body : {};
  const face = src.face && typeof src.face === 'object' ? src.face : {};
  const skin = src.skin && typeof src.skin === 'object' ? src.skin : {};
  const hair = src.hair && typeof src.hair === 'object' ? src.hair : {};
  const outfit = src.outfit && typeof src.outfit === 'object' ? src.outfit : {};

  const top = pickEnum(outfit.top, TOP_OUTFITS, DEFAULT_AVATAR_SPEC.outfit.top);
  const bottomFallback = top === 'dress' || top === 'jumpsuit' ? 'none' : DEFAULT_AVATAR_SPEC.outfit.bottom;

  return {
    version: AVATAR_SPEC_VERSION,
    name: cleanOptionalString(src.name, 120) || DEFAULT_AVATAR_SPEC.name,
    style: pickEnum(src.style, AVATAR_STYLES, DEFAULT_AVATAR_SPEC.style),
    castIngredientId: cleanOptionalString(src.castIngredientId, 128),
    referenceImageUrl: cleanOptionalString(src.referenceImageUrl, 1024),
    body: {
      heightCm: Math.round(clamp(body.heightCm, 135, 215, DEFAULT_AVATAR_SPEC.body.heightCm)),
      build: Number(clamp(body.build, 0, 1, DEFAULT_AVATAR_SPEC.body.build).toFixed(2)),
      age: Math.round(clamp(body.age, 18, 85, DEFAULT_AVATAR_SPEC.body.age)),
      shoulders: Number(clamp(body.shoulders, 0, 1, DEFAULT_AVATAR_SPEC.body.shoulders).toFixed(2)),
      waist: Number(clamp(body.waist, 0, 1, DEFAULT_AVATAR_SPEC.body.waist).toFixed(2)),
      hips: Number(clamp(body.hips, 0, 1, DEFAULT_AVATAR_SPEC.body.hips).toFixed(2)),
      limbLength: Number(clamp(body.limbLength, 0, 1, DEFAULT_AVATAR_SPEC.body.limbLength).toFixed(2)),
      presentation: pickEnum(body.presentation, AVATAR_PRESENTATIONS, DEFAULT_AVATAR_SPEC.body.presentation),
    },
    face: {
      jawWidth: Number(clamp(face.jawWidth, 0, 1, DEFAULT_AVATAR_SPEC.face.jawWidth).toFixed(2)),
      browDepth: Number(clamp(face.browDepth, 0, 1, DEFAULT_AVATAR_SPEC.face.browDepth).toFixed(2)),
      noseLength: Number(clamp(face.noseLength, 0, 1, DEFAULT_AVATAR_SPEC.face.noseLength).toFixed(2)),
      cheekbones: Number(clamp(face.cheekbones, 0, 1, DEFAULT_AVATAR_SPEC.face.cheekbones).toFixed(2)),
      eyeSize: Number(clamp(face.eyeSize, 0, 1, DEFAULT_AVATAR_SPEC.face.eyeSize).toFixed(2)),
      eyeColor: pickColor(face.eyeColor, DEFAULT_AVATAR_SPEC.face.eyeColor),
    },
    skin: {
      tone: pickColor(skin.tone, DEFAULT_AVATAR_SPEC.skin.tone),
      roughness: Number(clamp(skin.roughness, 0.2, 0.95, DEFAULT_AVATAR_SPEC.skin.roughness).toFixed(2)),
    },
    hair: {
      style: pickEnum(hair.style, HAIR_STYLES, DEFAULT_AVATAR_SPEC.hair.style),
      color: pickColor(hair.color, DEFAULT_AVATAR_SPEC.hair.color),
      volume: Number(clamp(hair.volume, 0, 1, DEFAULT_AVATAR_SPEC.hair.volume).toFixed(2)),
    },
    outfit: {
      top,
      topColor: pickColor(outfit.topColor, DEFAULT_AVATAR_SPEC.outfit.topColor),
      bottom: pickEnum(outfit.bottom, BOTTOM_OUTFITS, bottomFallback),
      bottomColor: pickColor(outfit.bottomColor, DEFAULT_AVATAR_SPEC.outfit.bottomColor),
      footwear: pickEnum(outfit.footwear, FOOTWEAR_STYLES, DEFAULT_AVATAR_SPEC.outfit.footwear),
      footwearColor: pickColor(outfit.footwearColor, DEFAULT_AVATAR_SPEC.outfit.footwearColor),
    },
  };
}

export function mergeAvatarSpec(base, patch = {}) {
  const current = normalizeAvatarSpec(base);
  if (!patch || typeof patch !== 'object') return current;
  return normalizeAvatarSpec({
    ...current,
    ...patch,
    body: { ...current.body, ...(patch.body || {}) },
    face: { ...current.face, ...(patch.face || {}) },
    skin: { ...current.skin, ...(patch.skin || {}) },
    hair: { ...current.hair, ...(patch.hair || {}) },
    outfit: { ...current.outfit, ...(patch.outfit || {}) },
  });
}

export const AVATAR_PRESETS = Object.freeze([
  {
    id: 'silver-noir',
    label: 'Silver Leather Lead',
    description: 'Tall stylized woman in her 40s with short silver hair and a black leather jacket.',
    spec: normalizeAvatarSpec({
      name: 'Silver Leather Lead',
      style: 'stylized',
      body: { heightCm: 180, build: 0.45, age: 44, shoulders: 0.48, waist: 0.42, hips: 0.56, limbLength: 0.58, presentation: 'feminine' },
      face: { jawWidth: 0.42, browDepth: 0.45, noseLength: 0.48, cheekbones: 0.72, eyeSize: 0.62, eyeColor: '#5a8ba8' },
      skin: { tone: '#d7a98c', roughness: 0.52 },
      hair: { style: 'short', color: '#cfd4dc', volume: 0.55 },
      outfit: { top: 'leather_jacket', topColor: '#1b1d22', bottom: 'jeans', bottomColor: '#1e2530', footwear: 'boots', footwearColor: '#141314' },
    }),
  },
  {
    id: 'indie-vocalist',
    label: 'Indie Vocalist',
    description: 'Warm realistic performer with long auburn hair and a burgundy hoodie.',
    spec: normalizeAvatarSpec({
      name: 'Indie Vocalist',
      style: 'realistic',
      body: { heightCm: 168, build: 0.4, age: 27, shoulders: 0.44, waist: 0.44, hips: 0.54, limbLength: 0.52, presentation: 'feminine' },
      face: { jawWidth: 0.44, browDepth: 0.4, noseLength: 0.46, cheekbones: 0.6, eyeSize: 0.56, eyeColor: '#4c7a56' },
      skin: { tone: '#e2b99b', roughness: 0.58 },
      hair: { style: 'long', color: '#7a3320', volume: 0.65 },
      outfit: { top: 'hoodie', topColor: '#6f2232', bottom: 'jeans', bottomColor: '#293d5c', footwear: 'sneakers', footwearColor: '#dcd9d2' },
    }),
  },
  {
    id: 'cinema-director',
    label: 'Noir Detective',
    description: 'Broad-shouldered realistic man in his 50s in a charcoal suit.',
    spec: normalizeAvatarSpec({
      name: 'Noir Detective',
      style: 'realistic',
      body: { heightCm: 184, build: 0.68, age: 52, shoulders: 0.72, waist: 0.6, hips: 0.48, limbLength: 0.54, presentation: 'masculine' },
      face: { jawWidth: 0.72, browDepth: 0.68, noseLength: 0.58, cheekbones: 0.55, eyeSize: 0.44, eyeColor: '#5c4b3b' },
      skin: { tone: '#c79572', roughness: 0.64 },
      hair: { style: 'short', color: '#4d4c4a', volume: 0.42 },
      outfit: { top: 'suit', topColor: '#2d3138', bottom: 'trousers', bottomColor: '#24272d', footwear: 'shoes', footwearColor: '#191716' },
    }),
  },
  {
    id: 'cyber-runner',
    label: 'Neon Runner',
    description: 'Stylized cyberpunk protagonist with an electric blue bob and teal jumpsuit.',
    spec: normalizeAvatarSpec({
      name: 'Neon Runner',
      style: 'stylized',
      body: { heightCm: 174, build: 0.48, age: 24, shoulders: 0.52, waist: 0.44, hips: 0.5, limbLength: 0.62, presentation: 'neutral' },
      face: { jawWidth: 0.46, browDepth: 0.42, noseLength: 0.44, cheekbones: 0.68, eyeSize: 0.68, eyeColor: '#36c2cf' },
      skin: { tone: '#9d6b4b', roughness: 0.48 },
      hair: { style: 'bob', color: '#2b6cb0', volume: 0.62 },
      outfit: { top: 'jumpsuit', topColor: '#1a4f5a', bottom: 'none', bottomColor: '#1a4f5a', footwear: 'boots', footwearColor: '#181b20' },
    }),
  },
  {
    id: 'voice-host',
    label: 'Voice Agent Host',
    description: 'Approachable studio host with warm dark skin, afro hair, and crisp blazer.',
    spec: normalizeAvatarSpec({
      name: 'Voice Agent Host',
      style: 'realistic',
      body: { heightCm: 176, build: 0.55, age: 34, shoulders: 0.56, waist: 0.5, hips: 0.54, limbLength: 0.5, presentation: 'neutral' },
      face: { jawWidth: 0.54, browDepth: 0.5, noseLength: 0.52, cheekbones: 0.65, eyeSize: 0.54, eyeColor: '#3d281a' },
      skin: { tone: '#6b442d', roughness: 0.55 },
      hair: { style: 'afro', color: '#1b1716', volume: 0.78 },
      outfit: { top: 'suit', topColor: '#23424a', bottom: 'trousers', bottomColor: '#1c2329', footwear: 'shoes', footwearColor: '#241c17' },
    }),
  },
]);

const NAMED_COLORS = Object.freeze({
  black: '#1c1d21',
  charcoal: '#2e3138',
  white: '#e7e8ec',
  silver: '#cfd4dc',
  gray: '#8a8f98',
  grey: '#8a8f98',
  blonde: '#d9b566',
  blond: '#d9b566',
  golden: '#cfa047',
  brown: '#5c3c28',
  brunette: '#472f21',
  auburn: '#7d3421',
  ginger: '#b85327',
  red: '#9e2626',
  crimson: '#8a1c26',
  burgundy: '#6b1e2e',
  pink: '#d4689a',
  purple: '#6b3fa0',
  violet: '#7042a8',
  blue: '#2b5ca8',
  navy: '#1d3254',
  teal: '#1e6e78',
  cyan: '#2ba6b8',
  green: '#2d6e47',
  emerald: '#237a52',
  olive: '#5c6638',
  yellow: '#d4aa32',
  orange: '#c96524',
  tan: '#b88f64',
  beige: '#cbb597',
  amber: '#b57b28',
  hazel: '#7a6c3c',
});

const SKIN_TONES = Object.freeze([
  [/\b(very pale|porcelain|ivory)\b/i, '#f1d5c2', 'porcelain skin'],
  [/\b(pale|fair|light skin)\b/i, '#e6be9f', 'fair skin'],
  [/\b(olive skin|mediterranean|olive tone)\b/i, '#c99b72', 'olive skin'],
  [/\b(tan skin|tanned|bronze|golden skin)\b/i, '#be8b62', 'tan skin'],
  [/\b(warm brown|medium brown|caramel skin)\b/i, '#9b6745', 'warm brown skin'],
  [/\b(deep brown|dark brown|dark skin|ebony|rich brown)\b/i, '#5f3b26', 'deep brown skin'],
]);

function findColorNear(text, anchorRegex) {
  const match = anchorRegex.exec(text);
  if (!match) return null;
  const start = Math.max(0, match.index - 28);
  const windowText = text.slice(start, match.index + match[0].length + 16).toLowerCase();
  const anchorPos = match.index - start;
  let best = null;
  for (const [name, hex] of Object.entries(NAMED_COLORS)) {
    const re = new RegExp(`\\b${name}\\b`, 'g');
    let m;
    while ((m = re.exec(windowText)) !== null) {
      const dist = Math.abs(anchorPos - (m.index + name.length));
      if (!best || dist < best.dist) best = { name, hex, dist };
    }
  }
  return best ? { name: best.name, hex: best.hex } : null;
}

/**
 * Deterministically translates natural-language customization instructions into
 * a partial HumanoidAvatarSpec patch so agents and users can iterate rapidly
 * even without an external LLM round-trip.
 */
export function parseAvatarInstructions(instructions, currentSpec = DEFAULT_AVATAR_SPEC) {
  const text = String(instructions || '').trim();
  if (!text) return { patch: {}, summary: 'No instructions provided.', matchedTerms: [] };

  const base = normalizeAvatarSpec(currentSpec);
  const patch = { body: {}, face: {}, skin: {}, hair: {}, outfit: {} };
  const matchedTerms = [];

  // Style
  if (/\b(stylized|stylised|anime|cartoon|pixar|illustrated|cel[- ]?shaded)\b/i.test(text)) {
    patch.style = 'stylized';
    matchedTerms.push('style: stylized');
  } else if (/\b(realistic|photoreal|photorealistic|lifelike|naturalistic)\b/i.test(text)) {
    patch.style = 'realistic';
    matchedTerms.push('style: realistic');
  }

  // Presentation
  if (/\b(woman|female|lady|girl|feminine|her|she)\b/i.test(text)) {
    patch.body.presentation = 'feminine';
    patch.body.shoulders = 0.44;
    patch.body.waist = 0.42;
    patch.body.hips = 0.58;
    patch.face.jawWidth = 0.42;
    patch.face.cheekbones = 0.66;
    matchedTerms.push('presentation: feminine');
  } else if (/\b(man|male|guy|boy|masculine|his|he)\b/i.test(text)) {
    patch.body.presentation = 'masculine';
    patch.body.shoulders = 0.68;
    patch.body.waist = 0.56;
    patch.body.hips = 0.46;
    patch.face.jawWidth = 0.68;
    patch.face.browDepth = 0.62;
    matchedTerms.push('presentation: masculine');
  } else if (/\b(androgynous|non[- ]?binary|neutral)\b/i.test(text)) {
    patch.body.presentation = 'neutral';
    matchedTerms.push('presentation: neutral');
  }

  // Height
  const cmMatch = /\b(1[3-9]\d|20\d|21[0-5])\s*cm\b/i.exec(text);
  const ftMatch = /\b([4-6])\s*(?:'|ft|foot|feet)\s*(?:(\d{1,2})\s*(?:"|in|inch|inches)?)?/i.exec(text);
  if (cmMatch) {
    patch.body.heightCm = Number(cmMatch[1]);
    matchedTerms.push(`height: ${patch.body.heightCm} cm`);
  } else if (ftMatch) {
    const cm = Math.round(Number(ftMatch[1]) * 30.48 + (ftMatch[2] ? Number(ftMatch[2]) * 2.54 : 0));
    patch.body.heightCm = clamp(cm, 135, 215, base.body.heightCm);
    matchedTerms.push(`height: ${patch.body.heightCm} cm`);
  } else if (/\b(very tall|towering)\b/i.test(text)) {
    patch.body.heightCm = 194;
    matchedTerms.push('height: very tall (194 cm)');
  } else if (/\b(tall)\b/i.test(text)) {
    patch.body.heightCm = 183;
    matchedTerms.push('height: tall (183 cm)');
  } else if (/\b(petite|short stature|very short)\b/i.test(text)) {
    patch.body.heightCm = 156;
    matchedTerms.push('height: petite (156 cm)');
  }

  // Age
  const decadeMatch = /\b(?:in (?:his|her|their) )?([2-8])0s\b/i.exec(text);
  const exactAgeMatch = /\b([1-8]\d)\s*(?:years?\s*old|yo|y\/o)\b/i.exec(text);
  if (exactAgeMatch) {
    patch.body.age = Number(exactAgeMatch[1]);
    matchedTerms.push(`age: ${patch.body.age}`);
  } else if (decadeMatch) {
    patch.body.age = Number(decadeMatch[1]) * 10 + 4;
    matchedTerms.push(`age: ${decadeMatch[1]}0s (${patch.body.age})`);
  } else if (/\b(elderly|older|senior|aged)\b/i.test(text)) {
    patch.body.age = 68;
    matchedTerms.push('age: older (68)');
  } else if (/\b(young|youthful|twenties)\b/i.test(text)) {
    patch.body.age = 24;
    matchedTerms.push('age: young (24)');
  }

  // Build / proportions
  if (/\b(muscular|buff|heavy|stocky|brawny)\b/i.test(text)) {
    patch.body.build = 0.82;
    patch.body.shoulders = Math.max(patch.body.shoulders ?? base.body.shoulders, 0.74);
    matchedTerms.push('build: muscular');
  } else if (/\b(athletic|fit|toned)\b/i.test(text)) {
    patch.body.build = 0.62;
    matchedTerms.push('build: athletic');
  } else if (/\b(slender|slim|lean|thin|wiry)\b/i.test(text)) {
    patch.body.build = 0.28;
    patch.body.waist = 0.34;
    matchedTerms.push('build: slender');
  }
  if (/\bbroad[- ]?shoulders?\b/i.test(text)) {
    patch.body.shoulders = 0.8;
    matchedTerms.push('shoulders: broad');
  }

  // Skin tone
  for (const [re, hex, label] of SKIN_TONES) {
    if (re.test(text)) {
      patch.skin.tone = hex;
      matchedTerms.push(label);
      break;
    }
  }

  // Hair style + color
  const hairStyleRules = [
    [/\b(bald|shaved head)\b/i, 'bald'],
    [/\b(buzz ?cut|buzz)\b/i, 'buzz'],
    [/\b(ponytail|tied back)\b/i, 'ponytail'],
    [/\b(afro|curly afro)\b/i, 'afro'],
    [/\b(bob|bob cut)\b/i, 'bob'],
    [/\b(long\s+(?:\w+\s+)?hair|flowing hair)\b/i, 'long'],
    [/\b(medium\s+(?:\w+\s+)?hair|shoulder[- ]length)\b/i, 'medium'],
    [/\b(short\s+(?:\w+\s+)?hair|pixie|cropped hair)\b/i, 'short'],
  ];
  for (const [re, style] of hairStyleRules) {
    if (re.test(text)) {
      patch.hair.style = style;
      matchedTerms.push(`hair style: ${style}`);
      break;
    }
  }
  const hairColor = findColorNear(text, /\b(hair|bob|ponytail|afro|buzz|locks|curls)\b/i);
  if (hairColor) {
    patch.hair.color = hairColor.hex;
    matchedTerms.push(`hair color: ${hairColor.name}`);
  }

  // Eyes
  const eyeColor = findColorNear(text, /\b(eyes?)\b/i);
  if (eyeColor) {
    patch.face.eyeColor = eyeColor.hex;
    matchedTerms.push(`eye color: ${eyeColor.name}`);
  }
  if (/\b(big|large|wide)\s+eyes\b/i.test(text)) {
    patch.face.eyeSize = 0.78;
    matchedTerms.push('eyes: large');
  }

  // Outfit top
  const topRules = [
    [/\b(leather jacket|biker jacket|moto jacket)\b/i, 'leather_jacket'],
    [/\b(suit|blazer|tuxedo)\b/i, 'suit'],
    [/\b(hoodie|sweatshirt)\b/i, 'hoodie'],
    [/\b(jumpsuit|flight ?suit|coveralls)\b/i, 'jumpsuit'],
    [/\b(dress|gown)\b/i, 'dress'],
    [/\b(t-?shirt|tee)\b/i, 'tee'],
    [/\b(jacket|coat|trench)\b/i, 'jacket'],
  ];
  for (const [re, top] of topRules) {
    if (re.test(text)) {
      patch.outfit.top = top;
      matchedTerms.push(`top: ${top}`);
      const color = findColorNear(text, re);
      if (color) {
        patch.outfit.topColor = color.hex;
        matchedTerms.push(`top color: ${color.name}`);
      } else if (top === 'leather_jacket') {
        patch.outfit.topColor = '#1b1d22';
      }
      if (top === 'dress' || top === 'jumpsuit') patch.outfit.bottom = 'none';
      break;
    }
  }

  // Outfit bottom
  const bottomRules = [
    [/\b(jeans|denim)\b/i, 'jeans'],
    [/\b(trousers|slacks|pants)\b/i, 'trousers'],
    [/\b(skirt)\b/i, 'skirt'],
    [/\b(shorts)\b/i, 'shorts'],
  ];
  for (const [re, bottom] of bottomRules) {
    if (re.test(text)) {
      patch.outfit.bottom = bottom;
      matchedTerms.push(`bottom: ${bottom}`);
      const color = findColorNear(text, re);
      if (color) {
        patch.outfit.bottomColor = color.hex;
        matchedTerms.push(`bottom color: ${color.name}`);
      }
      break;
    }
  }

  // Footwear
  if (/\b(boots?|combat boots?)\b/i.test(text)) {
    patch.outfit.footwear = 'boots';
    matchedTerms.push('footwear: boots');
  } else if (/\b(sneakers?|trainers?)\b/i.test(text)) {
    patch.outfit.footwear = 'sneakers';
    matchedTerms.push('footwear: sneakers');
  } else if (/\b(dress shoes?|loafers?|heels?|shoes?)\b/i.test(text)) {
    patch.outfit.footwear = 'shoes';
    matchedTerms.push('footwear: shoes');
  }

  // Strip empty nested objects
  for (const key of ['body', 'face', 'skin', 'hair', 'outfit']) {
    if (Object.keys(patch[key]).length === 0) delete patch[key];
  }

  const summary = matchedTerms.length
    ? `Applied ${matchedTerms.length} customization${matchedTerms.length === 1 ? '' : 's'}: ${matchedTerms.join(', ')}.`
    : 'No recognized avatar traits found in instructions; spec unchanged.';

  return { patch, summary, matchedTerms };
}
