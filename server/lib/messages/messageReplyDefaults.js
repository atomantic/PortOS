// Shared default reply-draft template for Messages, used by the evaluator and the Config tab.

// Channel-neutral: the same default drafts email, Telegram, Signal and Slack replies.
// It has no instructions block: the evaluator appends operator instructions once,
// and skips that append when a stored template already places them itself.
export const DEFAULT_REPLY_TEMPLATE = 'Draft a reply to the following message. Write a clear, concise reply that matches the tone of the original message and suits the channel it arrived on.';

/** True when a template contains the literal `{{instructions}}` tag, the only place the renderer substitutes them; a bare `{{#instructions}}` section does not count. */
export const templateEmbedsInstructions = (template) => template.includes('{{instructions}}');
