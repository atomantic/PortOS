import { useLayoutEffect } from 'react';
import { createEvent, render, screen } from '@testing-library/react';

// Types `text` into the field named `label` after it is on screen and before the page's effects run,
// as a fast typist does on a busy machine.
export function renderAndTypeOnMount(ui, label, text) {
  function Typist() {
    useLayoutEffect(() => {
      const field = screen.getByLabelText(label);
      // Not fireEvent: its nested act() would push the page's own effects outside render's act().
      field.dispatchEvent(createEvent.change(field, { target: { value: text } }));
    }, []);
    return null;
  }
  render(<>{ui}<Typist /></>);
  return screen.getByLabelText(label);
}
