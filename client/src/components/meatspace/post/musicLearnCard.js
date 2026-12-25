/** Visual and recognition practice for the shipped music-theory Learn Cards.
 * Derive from the existing prompt/answer so previously imported decks and their
 * review history need no migration. Unrecognized cards keep typed recall.
 */
const TRIADS = ['major', 'minor', 'diminished', 'augmented', 'suspended second', 'suspended fourth'];
const SEVENTHS = ['major seventh', 'minor seventh', 'dominant seventh', 'diminished seventh', 'half-diminished seventh', 'minor major seventh'];
const INTERVALS = ['minor second', 'major second', 'minor third', 'major third', 'perfect fourth', 'augmented fourth', 'diminished fifth', 'tritone', 'perfect fifth', 'minor sixth', 'major sixth', 'minor seventh', 'major seventh', 'octave'];
const KEYS = ['C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯', 'F', 'B♭', 'E♭', 'A♭', 'D♭', 'G♭', 'C♭'];
const MINOR_KEYS = ['A', 'E', 'B', 'F♯', 'C♯', 'G♯', 'D♯', 'A♯', 'D', 'G', 'C', 'F', 'B♭', 'E♭', 'A♭'];
const LETTERS = 'CDEFGAB';
const NOTE = '[A-G][♯♭]?';
const sharpSteps = [10, 7, 11, 8, 5, 9, 6]; // F5 C5 G5 D5 A4 E5 B4
const flatSteps = [6, 9, 5, 8, 4, 7, 3]; // B4 E5 A4 D5 G4 C5 F4

function ascendingNotes(names) {
  let previous = -1;
  return names.map(name => {
    let step = LETTERS.indexOf(name[0]);
    while (step <= previous) step += 7;
    previous = step;
    return { step, accidental: name.slice(1), name };
  });
}

function choicesFor(expected, pool, seed, accepted = []) {
  // Aliases of the correct answer must never be distractors (tritone is
  // accepted for both augmented fourth and diminished fifth).
  const equivalent = new Set([expected, ...accepted].map(x => x.toLowerCase()));
  if (['tritone', 'augmented fourth', 'diminished fifth'].includes(expected)) {
    for (const name of ['tritone', 'augmented fourth', 'diminished fifth']) equivalent.add(name);
  }
  const hash = [...seed].reduce((n, ch) => (Math.imul(n, 31) + ch.charCodeAt(0)) >>> 0, 0);
  const candidates = pool.filter(name => !equivalent.has(name.toLowerCase()));
  const choices = Array.from({ length: 3 }, (_, i) => candidates[(hash + i) % candidates.length]);
  choices.splice((hash >>> 16) % 4, 0, expected);
  return choices;
}

export function musicLearnCard({ prompt = '', expected, accept = [], cardId } = {}) {
  if (typeof expected !== 'string') return null;
  const chord = prompt.match(new RegExp(`^Chord quality, root first: (${NOTE}(?: ${NOTE}){2,3})$`));
  const interval = prompt.match(new RegExp(`^Interval: (${NOTE}) up to (${NOTE})$`));
  const semitones = /^Usual name of an interval of (?:[1-9]|1[012]) semitones?$/.test(prompt);
  const key = prompt.match(/^(Major|Minor) key with (?:no sharps or flats|([1-7]) (sharp|flat)s? \(([A-G♯♭ ]+)\))$/);
  let pool, staff = null;
  if (chord) {
    const names = chord[1].split(' ');
    pool = names.length === 3 ? TRIADS : SEVENTHS;
    if (!pool.includes(expected)) return null;
    staff = { kind: 'chord', notes: ascendingNotes(names) };
  } else if ((interval || semitones) && INTERVALS.includes(expected)) {
    pool = INTERVALS;
    if (interval) staff = { kind: 'interval', notes: ascendingNotes(interval.slice(1)) };
  } else if (key) {
    const major = key[1] === 'Major';
    pool = (major ? KEYS : MINOR_KEYS).map(name => `${name} ${major ? 'major' : 'minor'}`);
    if (!pool.includes(expected)) return null;
    const steps = key[3] === 'flat' ? flatSteps : sharpSteps;
    staff = { kind: 'signature', notes: steps.slice(0, Number(key[2]) || 0).map(step => ({ step, accidental: key[3] === 'flat' ? '♭' : '♯' })) };
  } else return null;
  return { staff, choices: choicesFor(expected, pool, cardId || prompt, accept) };
}
