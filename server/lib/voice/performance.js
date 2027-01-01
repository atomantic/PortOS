// The exact direction the selected speech engine receives, shared by preview and synthesis.
export const voiceInstructions = ({ instructions, direction }) => [instructions, direction].filter(Boolean).join('\n');
export const isDirectedEngine = engine => ['auk', 'zonos-small', 'qwen-design'].includes(engine);
