/**
 * Which on-screen content must stay out of AI prompts (Gmail and Google
 * Calendar, per `server/lib/googleWorkspaceAccess.js`).
 *
 * A view spreads `data-ai-private={predicate || undefined}` on the element holding the content;
 * `services/domIndex.js` drops marked content from what the voice agent sees.
 */
export const isGmailMessage = (message, account) => message?.source === 'gmail' || account?.type === 'gmail';

// An event whose source is not known to be Outlook counts as Google.
export const isGoogleEvent = (event) => event?.source !== 'outlook-calendar';

// Timeline rows and Tribe touchpoints name no calendar provider, so every
// calendar entry there counts as Google.
export const isGoogleActivitySource = (source) => source === 'gmail' || source === 'calendar';
