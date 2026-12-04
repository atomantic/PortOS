/** `deepFreeze(value)` freezes an object tree in place and returns it, so a static catalog cannot be mutated at runtime. */
export const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};
