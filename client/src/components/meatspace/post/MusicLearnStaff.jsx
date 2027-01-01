/** A compact treble staff for isolated interval/chord and key-signature
 * exercises. Whole-note heads avoid suggesting a rhythm; no answer is encoded
 * in the accessible label. C4 is step zero, E4 the bottom line.
 */
const y = step => 100 - (step - 2) * 8;
const MUSIC_FONT = "'Bravura','Noto Music','Segoe UI Symbol',ui-serif,serif";

function ledgerSteps(step) {
  const lines = [];
  for (let s = 0; s >= step; s -= 2) lines.push(s);
  for (let s = 12; s <= step; s += 2) lines.push(s);
  return lines;
}

export default function MusicLearnStaff({ staff }) {
  if (!staff) return null;
  const { kind, notes } = staff;
  const emptySignature = kind === 'signature' && notes.length === 0;
  const label = kind === 'signature'
    ? `Treble staff, ${notes.length ? notes.map(n => n.accidental).join(' ') : 'no accidentals'}`
    : `Treble staff, ${notes.map(n => n.name).join(kind === 'interval' ? ' then ' : ', ')}`;
  return (
    <svg role="img" aria-label={label} viewBox="0 0 320 144" className="mx-auto mt-3 w-full max-w-xs text-port-text">
      {[2, 4, 6, 8, 10].map(step => <line key={step} x1="12" x2="308" y1={y(step)} y2={y(step)} stroke="currentColor" strokeWidth="1.2" />)}
      <text x="20" y="108" fontFamily={MUSIC_FONT} fontSize="76" fill="currentColor">𝄞</text>
      {emptySignature && (
        <text x="160" y="132" textAnchor="middle" fontSize="13" fill="currentColor">No sharps or flats</text>
      )}
      {notes.map((note, i) => {
        const x = kind === 'signature' ? 92 + i * 26 : kind === 'interval' ? 132 + i * 108 : 186 + (i > 0 && note.step === notes[i - 1].step + 1 ? 19 : 0);
        return kind === 'signature'
          ? <text key={note.step} x={x} y={y(note.step)} fontFamily={MUSIC_FONT} fontSize="28" dominantBaseline="central" fill="currentColor">{note.accidental}</text>
          : <g key={note.step}>
            {ledgerSteps(note.step).map(step => <line key={step} x1={x - 16} x2={x + 16} y1={y(step)} y2={y(step)} stroke="currentColor" strokeWidth="1.2" />)}
            {note.accidental && <text x={kind === 'chord' ? 148 - i * 10 : x - 27} y={y(note.step)} fontFamily={MUSIC_FONT} fontSize="25" dominantBaseline="central" fill="currentColor">{note.accidental}</text>}
            <ellipse cx={x} cy={y(note.step)} rx="10" ry="6" transform={`rotate(-15 ${x} ${y(note.step)})`} fill="none" stroke="currentColor" strokeWidth="2.5" />
          </g>;
      })}
    </svg>
  );
}
