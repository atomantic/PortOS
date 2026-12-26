/** Gallery prompts may be absent, whitespace, or the legacy display placeholder. */
export const hasMediaPrompt = value => typeof value === 'string' && !!value.trim() && value.trim() !== '(no prompt)';
