/**
 * The untrusted-content ingress vocabulary.
 *
 * The ingress vocabulary alone — `UNTRUSTED_CONTENT_SOURCES` and `PRIVATE_UNTRUSTED_CONTENT_SOURCES`.
 * Split out of `untrustedContent.js` (which reaches `zod` and `node:crypto`) so the browser can import
 * it: the Abuse Guard panel offers exactly the sources the server screens, instead of restating them
 * and drifting (#7680).
 *
 * Its own leaf so the browser can import it: `untrustedContent.js` reaches
 * `zod` and, through `modelAbuseGuard.js`, `node:crypto`, and the settings
 * panel needs nothing but these two lists. A source the server screens but
 * the panel never offers is stuck on the shipped defaults forever — its
 * `classifierMode`, limits and provider pin are all unreachable — which is
 * exactly how `stacker-news` was screened but unconfigurable (#7680). One
 * definition, imported by both sides, makes that drift impossible rather
 * than merely tested for.
 */

// Channel names identify ingress, never a trust decision made by a model.
// `social-message` (private messages) and `social-reply` (public replies) are
// the ingress channels of a managed app using the managed untrusted-content API
// (docs/MANAGED_UNTRUSTED_API.md). Neither is in the private list: by owner
// decision (#21689) the operator pins them to local models but may switch either
// to a cloud text API from the Abuse Guard page.
export const UNTRUSTED_CONTENT_SOURCES = Object.freeze(['github-issue', 'github-pr', 'github-notification', 'stacker-news', 'x-saved', 'messages', 'email', 'imessage', 'signal', 'social-message', 'social-reply', 'stitch-recommendation']);
export const PRIVATE_UNTRUSTED_CONTENT_SOURCES = Object.freeze(['messages', 'email', 'imessage', 'signal']);
