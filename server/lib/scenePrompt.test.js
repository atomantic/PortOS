import { describe, it, expect } from 'vitest';
import {
  normalizeSlugline,
  normCharKey,
  buildCharByKey,
  matchSceneCharacters,
  buildPlaceByKey,
  matchScenePlace,
  matchCharactersInText,
  matchPlacesInText,
  matchObjectsInText,
  buildScenePrompt,
  buildScenePromptParts,
} from './scenePrompt.js';
import { escapeRegExp } from './textUtils.js';

describe('scenePrompt — canon mentions in prose', () => {
  it('matches literal names at Unicode word boundaries, including overlapping occurrences', () => {
    const cast = [
      { name: 'José' }, { name: 'Élodie' }, { name: 'Zoë' }, { name: 'Mira' },
      { name: 'a+b[2]?' }, { name: '!!' },
    ];
    expect(matchCharactersInText('JOSÉ met ÉLODIE, then a+b[2]? in a!!!. Miranda met ZOË', cast))
      .toEqual(cast.filter(({ name }) => name !== 'Mira'));
    expect(matchCharactersInText('Miranda met miRA', cast)).toEqual([cast[3]]);
    expect(matchCharactersInText('𐐀Mira Mira𐐀 _Mira Mira٢', cast)).toEqual([]);
  });

  it('matches aliases in entry order and deduplicates only matching entries', () => {
    const first = { id: 'same', name: 'Missing', aliases: ['', 'Vale'] };
    const second = { id: 'same', name: 'Vale' };
    const place = { name: 'Vale', aliases: ['Other'] };
    expect(matchCharactersInText('VALE', [first, second])).toEqual([first]);
    expect(matchObjectsInText('VALE', [{ id: 'same', name: 'Missing' }, second])).toEqual([second]);
    expect(matchPlacesInText('Other', [place])).toEqual([]);
  });

  it('agrees with the previous regex for generated case and boundary combinations', () => {
    const names = ['Mira', 'José', 'Élodie', 'Zoë', 'A+B', '!!', 'K', 's', 'i', 'Å', 'ß', 'µ', 'Σ', '𐐀', '\ud800'];
    const entries = names.map(name => ({ name }));
    const instances = [...new Set([
      ...names.flatMap(name => [name, name.toLowerCase(), name.toUpperCase()]),
      'ſ', 'K', 'İ', 'ı', 'Å', 'ẞ', 'μ', 'ς', '𐐨', '\ud800\udc00',
    ])];
    const neighbors = ['', ' ', '_', 'x', '9', 'é', '—', '𐐀', '٢', '\u0301', '\u0345', '😀'];
    const prior = names.map(name => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, 'iu'));
    for (const instance of instances) {
      for (const left of neighbors) {
        for (const right of neighbors) {
          const text = `${left}${instance}${right}`;
          expect(matchCharactersInText(text, entries), JSON.stringify(text))
            .toEqual(entries.filter((_, i) => prior[i].test(text)));
        }
      }
    }
  });
});

describe('scenePrompt — normalizeSlugline', () => {
  it('collapses em/en/hyphen + punctuation + spaces so equivalent sluglines match', () => {
    const a = normalizeSlugline('INT. KITCHEN — NIGHT');
    const b = normalizeSlugline('INT. KITCHEN – NIGHT');
    const c = normalizeSlugline('INT. KITCHEN - NIGHT');
    const d = normalizeSlugline('INT KITCHEN NIGHT');
    expect(a).toBe('INT KITCHEN NIGHT');
    expect(b).toBe('INT KITCHEN NIGHT');
    expect(c).toBe('INT KITCHEN NIGHT');
    expect(d).toBe('INT KITCHEN NIGHT');
  });

  it('uppercases and collapses whitespace', () => {
    expect(normalizeSlugline('int. kitchen — night')).toBe(normalizeSlugline('INT.    KITCHEN  —  NIGHT'));
  });

  it('handles falsy input', () => {
    expect(normalizeSlugline('')).toBe('');
    expect(normalizeSlugline(null)).toBe('');
    expect(normalizeSlugline(undefined)).toBe('');
  });
});

describe('scenePrompt — normCharKey', () => {
  it('strips leading "the " and lowercases', () => {
    expect(normCharKey('The Bartender')).toBe('bartender');
    expect(normCharKey('ARIA')).toBe('aria');
    expect(normCharKey('  Aria Reyes  ')).toBe('aria reyes');
  });
});

describe('scenePrompt — buildCharByKey + matchSceneCharacters', () => {
  const cast = [
    { id: 'c1', name: 'Aria Reyes', aliases: ['Aria', 'The Bartender'], physicalDescription: 'tall, dark hair' },
    { id: 'c2', name: 'Marcus', aliases: [], physicalDescription: 'broad shoulders' },
  ];

  it('indexes by name AND aliases', () => {
    const map = buildCharByKey(cast);
    expect(map.get('aria reyes')?.id).toBe('c1');
    expect(map.get('aria')?.id).toBe('c1');
    expect(map.get('bartender')?.id).toBe('c1'); // alias lookup also strips "the "
    expect(map.get('marcus')?.id).toBe('c2');
  });

  it('matches LLM scene names via either canonical name or alias, dedupes, preserves order', () => {
    const map = buildCharByKey(cast);
    const matched = matchSceneCharacters(['ARIA', 'Marcus', 'aria'], map);
    expect(matched.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('returns [] for empty / non-array input', () => {
    expect(matchSceneCharacters([], new Map())).toEqual([]);
    expect(matchSceneCharacters(null, new Map())).toEqual([]);
    expect(matchSceneCharacters(undefined, new Map())).toEqual([]);
  });
});

describe('scenePrompt — buildPlaceByKey + matchScenePlace', () => {
  const settings = [
    { id: 's1', slugline: 'INT. KITCHEN — NIGHT', description: 'cramped tile', palette: 'amber' },
    { id: 's2', name: 'EXT. ROOFTOP', slugline: '', description: 'wind-swept' },
  ];

  it('keys by slugline (preferred) then name (fallback)', () => {
    const map = buildPlaceByKey(settings);
    expect(map.get(normalizeSlugline('INT. KITCHEN — NIGHT'))?.id).toBe('s1');
    expect(map.get(normalizeSlugline('EXT. ROOFTOP'))?.id).toBe('s2');
  });

  it('matches with em-dash / hyphen drift', () => {
    const map = buildPlaceByKey(settings);
    expect(matchScenePlace('INT KITCHEN - NIGHT', map)?.id).toBe('s1');
    expect(matchScenePlace('int kitchen — night', map)?.id).toBe('s1');
  });

  it('returns null when slugline is empty or unmatched', () => {
    const map = buildPlaceByKey(settings);
    expect(matchScenePlace('', map)).toBeNull();
    expect(matchScenePlace('INT. SUBMARINE — DAWN', map)).toBeNull();
  });
});

describe('scenePrompt — buildScenePrompt', () => {
  const baseScene = { visualPrompt: 'wide shot of two figures squaring up across the bar' };

  it('emits style → title → setting → featuring → visual in order', () => {
    const out = buildScenePrompt(
      'Neon Saints',
      baseScene,
      [{ name: 'Aria', physicalDescription: 'tall, dark hair' }],
      'noir, rain-soaked, sodium street lights',
      { description: 'cramped chrome bar', palette: 'amber', recurringDetails: 'broken jukebox in corner' },
    );
    expect(out.indexOf('noir, rain-soaked, sodium street lights'))
      .toBeLessThan(out.indexOf('Neon Saints'));
    expect(out.indexOf('Neon Saints'))
      .toBeLessThan(out.indexOf('cramped chrome bar'));
    expect(out.indexOf('cramped chrome bar'))
      .toBeLessThan(out.indexOf('Featuring — Aria'));
    expect(out.indexOf('Featuring — Aria'))
      .toBeLessThan(out.indexOf('wide shot of two figures'));
  });

  it('prepends INT/EXT + time-of-day before the setting description (Cluster A)', () => {
    const out = buildScenePrompt(
      '',
      baseScene,
      [],
      '',
      { description: 'cramped chrome bar', intExt: 'INT', timeOfDay: 'night' },
    );
    expect(out).toContain('Interior, night.');
    expect(out.indexOf('Interior, night.'))
      .toBeLessThan(out.indexOf('cramped chrome bar'));
  });

  it('honors only one of intExt / timeOfDay if the other is null', () => {
    const intOnly = buildScenePrompt('', baseScene, [], '', { description: 'bar', intExt: 'EXT', timeOfDay: null });
    expect(intOnly).toContain('Exterior.');
    expect(intOnly).not.toContain(',');

    const todOnly = buildScenePrompt('', baseScene, [], '', { description: 'bar', intExt: null, timeOfDay: 'dawn' });
    expect(todOnly).toContain('dawn.');
    expect(todOnly).not.toContain('Interior');
    expect(todOnly).not.toContain('Exterior');
  });

  it('emits no metadata fragment when both fields are missing (legacy settings)', () => {
    const out = buildScenePrompt('', baseScene, [], '', { description: 'bar' });
    expect(out).not.toContain('Interior');
    expect(out).not.toContain('Exterior');
  });

  it('accepts pipeline-flavored characters (description in lieu of physicalDescription)', () => {
    const out = buildScenePrompt(
      'Series',
      baseScene,
      [{ name: 'Aria', description: 'tall, dark hair' }],
      '',
      null,
    );
    expect(out).toContain('Featuring — Aria: tall, dark hair');
  });

  it('skips characters with no visual descriptor (avoids "Aria: " junk fragments)', () => {
    const out = buildScenePrompt('S', baseScene, [{ name: 'Aria' }], '', null);
    expect(out).not.toContain('Featuring');
  });

  it('injects palette / era / weather / recurringDetails into the setting baseline (RICH spec)', () => {
    const out = buildScenePrompt(
      '',
      baseScene,
      [],
      '',
      {
        description: 'cramped chrome bar',
        palette: 'amber',
        era: 'late 1970s post-industrial',
        weather: 'sodium-vapor rain outside',
        recurringDetails: 'broken jukebox in corner',
      },
    );
    expect(out).toContain('cramped chrome bar');
    expect(out).toContain('Palette: amber');
    expect(out).toContain('Era: late 1970s post-industrial');
    expect(out).toContain('Weather: sodium-vapor rain outside');
    expect(out).toContain('broken jukebox in corner');
    // Description must precede every secondary fragment so the diffusion
    // model anchors on identity before atmospheric cues.
    expect(out.indexOf('cramped chrome bar'))
      .toBeLessThan(out.indexOf('Palette:'));
    expect(out.indexOf('Palette:'))
      .toBeLessThan(out.indexOf('Era:'));
    expect(out.indexOf('Era:'))
      .toBeLessThan(out.indexOf('Weather:'));
    expect(out.indexOf('Weather:'))
      .toBeLessThan(out.indexOf('broken jukebox'));
  });

  it('omits era / weather fragments when the matched place has no value for them', () => {
    const out = buildScenePrompt(
      '',
      baseScene,
      [],
      '',
      { description: 'cramped chrome bar', palette: 'amber' },
    );
    expect(out).toContain('cramped chrome bar');
    expect(out).toContain('Palette: amber');
    expect(out).not.toContain('Era:');
    expect(out).not.toContain('Weather:');
  });

  it('returns a long style + title + visual prompt whole and in order', () => {
    const style = 'S'.repeat(900);
    const title = 'T'.repeat(500);
    const visual = 'V'.repeat(1600) + ' END-OF-SCENE';
    const out = buildScenePrompt(title, { visualPrompt: visual }, [], style, null);
    expect(out).toBe(`${style}. ${title}. ${visual}`);
    expect(out.length).toBeGreaterThan(3000);
  });

  it('keeps every setting fragment and every character, in order', () => {
    const cast = Array.from({ length: 12 }, (_, i) => ({ name: `Char${i}`, physicalDescription: `desc${i} ${'x'.repeat(300)}` }));
    const out = buildScenePrompt('', baseScene, cast, '', {
      description: 'baseline description', palette: 'AMBER', era: '1970s', weather: 'rain', recurringDetails: 'broken jukebox',
    });
    for (const needle of ['baseline description', 'Palette: AMBER', 'Era: 1970s', 'Weather: rain', 'broken jukebox']) expect(out).toContain(needle);
    const positions = cast.map((c) => out.indexOf(`${c.name}: desc`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((x, y) => x - y));
    expect(out.endsWith(baseScene.visualPrompt)).toBe(true);
  });

  it('lists the blocks it added as additions that are exact substrings of the prompt', () => {
    const { prompt, additions } = buildScenePromptParts(
      'Neon Tide', baseScene, [{ name: 'Aria', physicalDescription: 'tall' }], 'film noir',
      { description: 'cramped bar', intExt: 'INT' },
    );
    expect(additions.map((item) => item.id)).toEqual(['scene-style', 'scene-title', 'scene-setting', 'scene-featuring']);
    expect(additions.map((item) => item.text)).toEqual(['film noir.', 'Neon Tide.', 'Interior. cramped bar', 'Featuring — Aria: tall']);
    for (const item of additions) expect(prompt).toContain(item.text);
    expect(prompt.endsWith(baseScene.visualPrompt)).toBe(true);
    expect(buildScenePromptParts('', baseScene, [], '', null).additions).toEqual([]);
  });

  it('falls back to scene.description when visualPrompt is missing (pipeline call shape)', () => {
    const out = buildScenePrompt('S', { description: 'a dim room' }, [], '', null);
    expect(out).toContain('a dim room');
  });

  it('returns empty string for fully empty inputs', () => {
    expect(buildScenePrompt('', {}, [], '', null)).toBe('');
  });
});

describe('scenePrompt — buildScenePrompt wardrobe appearances', () => {
  const baseScene = { visualPrompt: 'wide shot' };
  const aria = {
    id: 'c1',
    name: 'Aria',
    physicalDescription: 'tall, dark hair',
    wardrobes: [
      { id: 'wd-1', name: 'Field gear', description: 'mud-caked tactical jacket and boots' },
      { id: 'wd-2', name: 'Gala', description: 'emerald silk gown' },
    ],
  };

  it('appends the selected wardrobe after physicalDescription without replacing it', () => {
    const scene = { ...baseScene, characterAppearances: [{ characterId: 'c1', wardrobeId: 'wd-1' }] };
    const out = buildScenePrompt('S', scene, [aria], '', null);
    expect(out).toContain('Aria: tall, dark hair. Wearing: mud-caked tactical jacket and boots');
  });

  it('leaves the character on their physical description when no wardrobe is picked', () => {
    const out = buildScenePrompt('S', baseScene, [aria], '', null);
    expect(out).toContain('Featuring — Aria: tall, dark hair');
    expect(out).not.toContain('Wearing:');
  });

  it('ignores an appearance whose wardrobeId no longer resolves on the character', () => {
    const scene = { ...baseScene, characterAppearances: [{ characterId: 'c1', wardrobeId: 'wd-gone' }] };
    const out = buildScenePrompt('S', scene, [aria], '', null);
    expect(out).toContain('Aria: tall, dark hair');
    expect(out).not.toContain('Wearing:');
  });

  it('only applies the appearance to its matching characterId', () => {
    const marcus = { id: 'c2', name: 'Marcus', physicalDescription: 'broad shoulders', wardrobes: [] };
    const scene = { ...baseScene, characterAppearances: [{ characterId: 'c1', wardrobeId: 'wd-2' }] };
    const out = buildScenePrompt('S', scene, [aria, marcus], '', null);
    expect(out).toContain('Aria: tall, dark hair. Wearing: emerald silk gown');
    expect(out).toContain('Marcus: broad shoulders');
  });

  it('surfaces wardrobe even when the character has no physical description', () => {
    const ghost = { id: 'c3', name: 'Ghost', wardrobes: [{ id: 'wd-x', name: 'Cloak', description: 'a tattered grey cloak' }] };
    const scene = { ...baseScene, characterAppearances: [{ characterId: 'c3', wardrobeId: 'wd-x' }] };
    const out = buildScenePrompt('S', scene, [ghost], '', null);
    expect(out).toContain('Ghost: Wearing: a tattered grey cloak');
  });

  it('tolerates a malformed characterAppearances list', () => {
    const scene = { ...baseScene, characterAppearances: [null, { wardrobeId: 'wd-1' }, 'nope'] };
    const out = buildScenePrompt('S', scene, [aria], '', null);
    expect(out).toContain('Aria: tall, dark hair');
    expect(out).not.toContain('Wearing:');
  });
});
