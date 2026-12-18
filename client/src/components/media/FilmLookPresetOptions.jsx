import { FILM_LOOK_PRESET_CATEGORIES, FILM_LOOK_PRESETS } from '../../lib/filmLook.js';

/** Grouped `<option>` / `<optgroup>` entries for built-in film look presets (Clean + categorized stocks). */
export default function FilmLookPresetOptions() {
  const clean = FILM_LOOK_PRESETS.find((preset) => preset.id === 'none');
  return (
    <>
      {clean && <option key={clean.id} value={clean.id}>{clean.label}</option>}
      {FILM_LOOK_PRESET_CATEGORIES.map((category) => {
        const items = FILM_LOOK_PRESETS.filter((preset) => preset.id !== 'none' && (preset.category || 'analog') === category.id);
        if (!items.length) return null;
        return (
          <optgroup key={category.id} label={category.label}>
            {items.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          </optgroup>
        );
      })}
    </>
  );
}
