/** A native date field for a value that arrives after the key event, such as one from the address. */
import { useState } from 'react';

// A native date input reports "" while its mm/dd/yyyy segments are only
// partly typed, so binding it straight to the URL param wiped the field
// mid-keystroke. Hold the draft locally until the field loses focus and commit
// only complete dates (or an explicit clear).
export default function UrlDateInput({ value, onCommit, 'aria-label': label, ...inputProps }) {
  const [draft, setDraft] = useState(null);
  const handleChange = (e) => {
    const next = e.target.value;
    setDraft(next);
    if (next === '' && e.target.validity.badInput) return;
    // Typing a year passes through 0002, 0020, 0202 — valid dates, not intent.
    if (next !== '' && Number(next.slice(0, 4)) < 1900) return;
    if (next !== value) onCommit(next);
  };
  return (
    <input {...inputProps} aria-label={label} type="date" value={draft ?? value} onChange={handleChange} onBlur={() => setDraft(null)} />
  );
}
