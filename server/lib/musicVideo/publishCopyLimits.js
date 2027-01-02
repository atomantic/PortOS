// Release copy input caps shared by the request schema and the prompt builder, so what the schema accepts the prompt carries whole.
export const PUBLISH_COPY_NOTES_MAX = 8000;
export const PUBLISH_COPY_LYRICS_MAX = 4000;
export const PUBLISH_COPY_CHAPTERS_MAX = 1200;
export const PUBLISH_COPY_LESSONS_MAX = 3000;
export const PUBLISH_TITLE_LIMITS = Object.freeze({ youtube: 100, shorts: 100, reddit: 300, stackerNews: 80, substack: 100 });
// X's browser supports longer posts/replies for eligible subscriptions. The
// standard limit is informational for an unscheduled draft, not a storage cap.
// https://help.x.com/en/using-x/x-premium-how-to
export const PUBLISH_X_STANDARD_POST_MAX = 280;
export const PUBLISH_X_POST_MAX = 25_000;
export const isLongXPost = text => typeof text === 'string' && text.trim().length > PUBLISH_X_STANDARD_POST_MAX;

export const X_LONG_POST_SCHEDULE_MESSAGE = 'X does not currently support scheduling longer posts. Clear Schedule to fill the full post for manual posting.';
