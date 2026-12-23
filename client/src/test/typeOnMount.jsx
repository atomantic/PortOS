import { Profiler } from 'react';
import { createEvent, render, screen } from '@testing-library/react';

// Types `text` into the field named `label` in the commit that puts it on screen, before the page's
// effects run, as a fast typist does on a busy machine. Returns the field, or null when it appears
// later (after a load); it is typed into then.
export function renderAndTypeOnMount(ui, label, text, options) {
  let typed = false;
  const type = () => {
    const field = typed ? null : screen.queryByLabelText(label, options);
    if (!field) return;
    typed = true;
    // Not fireEvent: its nested act() would push the page's own effects outside render's act().
    field.dispatchEvent(createEvent.change(field, { target: { value: text } }));
  };
  render(<Profiler id="typist" onRender={type}>{ui}</Profiler>);
  return screen.queryByLabelText(label, options);
}
