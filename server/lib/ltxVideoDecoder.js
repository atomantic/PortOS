// Shared by the forms and execution boundaries. An omitted decoder uses the
// runtime's standard convolutional decoder.
export const LTX_VIDEO_DECODERS = Object.freeze(['conv', 'diffusion']);

export const supportsLtxDiffusionDecoder = (model, mode, { chaining = false } = {}) =>
  model?.runtime === 'ltx25' && ['text', 'image', 'ic-ingredients-25'].includes(mode) && !chaining;
