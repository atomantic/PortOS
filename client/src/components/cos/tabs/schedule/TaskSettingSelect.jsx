/**
 * One labeled choice in a scheduled task's own settings.
 *
 * `options` are `[value, text]` pairs. A saved value that is no longer among them stays
 * visible under `missingText`, so the card never shows another choice than the run uses.
 */
export default function TaskSettingSelect({ id, label, value, options, onChange, missingText = 'Saved choice (unavailable)' }) {
  const shown = options.some(([option]) => option === value) ? options : [...options, [value, missingText]];
  return (
    <label htmlFor={id} className="block text-sm text-port-text">
      {label}
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}
        className="mt-1 block w-full bg-port-bg border border-port-border rounded p-2 text-sm">
        {shown.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </label>
  );
}
