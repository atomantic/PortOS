import { describe, it, expect } from 'vitest';
import { notificationPullRequestView } from './githubNotificationPullRequest.js';

describe('notificationPullRequestView', () => {
  const row = (actor, actorType, trust) => ({
    subject_type: 'PullRequest',
    subject_api_url: 'https://api.github.com/repos/octocat/hello/pulls/7',
    repo_full_name: 'octocat/hello',
    state: 'open',
    suspect: false,
    trust,
    evidence: { subjectState: 'open', repoManaged: true, actor, actorType },
  });

  it('keeps a bot trusted by default in the screened lane, but reviews a listed trusted bot as trusted', () => {
    const account = { host: 'github.com', trust: 'public', trustedBots: ['google-labs-stitch[bot]'] };
    expect(notificationPullRequestView(account, row('dependabot[bot]', 'Bot', 'trusted'))).toMatchObject({ doReviewEligible: true, reviewEligible: true });
    expect(notificationPullRequestView(account, row('Google-Labs-Stitch[bot]', 'Bot', 'trusted'))).toMatchObject({ doReviewEligible: true, reviewEligible: false });
    expect(notificationPullRequestView(account, row('google-labs-stitch[bot]', 'Bot', 'outside'))).toMatchObject({ doReviewEligible: false, reviewEligible: true });
    expect(notificationPullRequestView(account, row('teammate', 'User', 'trusted'))).toMatchObject({ doReviewEligible: true, reviewEligible: false });
  });
});
