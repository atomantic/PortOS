/**
 * `ref={onColorPicked(save)}` on a color input: `save(color)` runs when its picker closes with another color. The input can keep the focus then.
 *
 * React folds the picker's closing `change` event into the `input` events that `onChange` gets while the color is
 * dragged, so `onChange` cannot tell them apart.
 */
export const onColorPicked = (save) => (input) => {
  const picked = () => save(input.value);
  input.addEventListener('change', picked);
  return () => input.removeEventListener('change', picked);
};
