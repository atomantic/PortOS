import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigateToUrlPinned = vi.fn();
vi.mock('../../services/browserService.js', () => ({ navigateToUrlPinned }));

const { readLatest, readPeople, readProfile, readSaved, savedExpression } = await import('./browserReader.js');

const page = (url, evalResult) => ({ id: 'page-1', url, evalResult });

describe('X browser read transport', () => {
  beforeEach(() => {
    navigateToUrlPinned.mockReset();
  });

  it('reads a public profile from the fixed X origin and bounds the normalized shape', async () => {
    navigateToUrlPinned.mockResolvedValue(page('https://x.com/Example_User', {
      profile: {
        displayName: 'Example User',
        username: 'Example_User',
        bio: 'A public bio',
        followers: 1296,
        following: 1777,
        postCount: 7473,
      },
      posts: [{
        remoteId: '123',
        authorHandle: 'Example_User',
        body: 'A public post',
        sourceUrl: 'https://x.com/example_user/status/123',
        impressions: 382,
        replies: 1,
        reposts: 2,
        likes: 3,
        bookmarks: 4,
      }],
    }));

    await expect(readProfile('Example_User')).resolves.toEqual({
      profile: {
        displayName: 'Example User',
        username: 'example_user',
        bio: 'A public bio',
        followers: 1296,
        following: 1777,
        postCount: 7473,
        url: 'https://x.com/Example_User',
      },
      posts: [expect.objectContaining({
        remoteId: '123',
        kind: 'post',
        engagements: 10,
        sourceUrl: 'https://x.com/example_user/status/123',
      })],
    });
    expect(navigateToUrlPinned).toHaveBeenCalledWith('https://x.com/Example_User', expect.objectContaining({
      evaluateExpression: expect.stringContaining('querySelectorAll'),
    }));
  });

  it('keeps account search and latest search as separate fixed, read-only operations', async () => {
    navigateToUrlPinned
      .mockResolvedValueOnce(page('https://x.com/search?q=example_user&src=typed_query&f=user', { handles: ['example_user', 'another_user'] }))
      .mockResolvedValueOnce(page('https://x.com/search?q=from%3Aexample_user+-filter%3Areplies&src=typed_query&f=live', {
        posts: [{ remoteId: '456', authorHandle: 'example_user', body: 'Latest post', sourceUrl: 'https://x.com/status/456' }],
      }));

    await expect(readPeople('example_user')).resolves.toEqual({ handles: ['example_user', 'another_user'], exactMatch: true });
    await expect(readLatest('example_user')).resolves.toEqual({ posts: [expect.objectContaining({ remoteId: '456', body: 'Latest post' })] });
    expect(navigateToUrlPinned.mock.calls[0][0]).toBe('https://x.com/search?q=example_user&src=typed_query&f=user');
    expect(navigateToUrlPinned.mock.calls[1][0]).toBe('https://x.com/search?q=from%3Aexample_user+-filter%3Areplies&src=typed_query&f=live');
  });

  it('rejects off-origin or wrong-page browser results', async () => {
    navigateToUrlPinned.mockResolvedValueOnce(page('https://example.com/example_user', { profile: {} }));
    await expect(readProfile('example_user')).rejects.toThrow('left the fixed origin');

    navigateToUrlPinned.mockResolvedValueOnce(page('https://x.com/other', { profile: {} }));
    await expect(readProfile('example_user')).rejects.toThrow('different page than the one requested');
  });

  it('reads saved posts only when the browser is signed in as the requested account', async () => {
    const saved = { remoteId: '55', authorHandle: 'someone', body: 'saved', sourceUrl: 'https://x.com/someone/status/55' };
    navigateToUrlPinned.mockResolvedValue(page('https://x.com/i/bookmarks', { loginRequired: false, activeHandle: 'Example_User', posts: [saved] }));
    await expect(readSaved({ kind: 'bookmark', username: 'example_user' })).resolves.toMatchObject({ posts: [{ remoteId: '55' }] });

    navigateToUrlPinned.mockResolvedValue(page('https://x.com/i/bookmarks', { loginRequired: false, activeHandle: 'other_account', posts: [saved] }));
    await expect(readSaved({ kind: 'bookmark', username: 'example_user' })).rejects.toMatchObject({ code: 'X_ACCOUNT_MISMATCH' });

    navigateToUrlPinned.mockResolvedValue(page('https://x.com/example_user/likes', { loginRequired: false, activeHandle: '', posts: [saved] }));
    await expect(readSaved({ kind: 'like', username: 'example_user' })).rejects.toMatchObject({ code: 'X_ACCOUNT_MISMATCH' });

    navigateToUrlPinned.mockResolvedValue(page('https://x.com/i/flow/login', { loginRequired: false, posts: [] }));
    await expect(readSaved({ kind: 'bookmark', username: 'example_user' })).rejects.toMatchObject({ code: 'X_LOGIN_REQUIRED' });
  });
});

function runSavedRead(frontier, viewports) {
  let viewport = 0;
  const scrollBy = vi.fn(() => { viewport = Math.min(viewport + 1, viewports.length - 1); });
  const location = new URL('https://x.com/i/bookmarks');
  const document = {
    querySelectorAll: () => viewports[viewport].map((id) => ({
      innerText: 'Fixture post',
      querySelector: () => null,
      querySelectorAll: (selector) => selector === 'a[href]' ? [{
        getAttribute: () => `/example/status/${id}`,
      }] : [],
    })),
    querySelector: (selector) => selector === 'article' ? {}
      : selector.includes('AppTabBar_Profile_Link') ? { getAttribute: () => '/example' } : null,
  };
  const result = runInNewContext(savedExpression(frontier), {
    document, location, URL, setTimeout: (fn) => fn(),
    window: { scrollBy, scrollTo: vi.fn(), innerHeight: 800 },
  });
  return { result, scrollBy };
}

describe('saved timeline overlap', () => {
  it('keeps new saves above the last successful frontier without scrolling', async () => {
    const { result, scrollBy } = runSavedRead(['60', '50', '40'], [['70', '60', '50', '40']]);
    const read = await result;
    expect(read.matchedFrontier).toBe(true);
    expect(read.posts.map(({ remoteId }) => remoteId)).toEqual(['70', '60', '50', '40']);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('collects new saves across virtualized screens before accepting ordered overlap', async () => {
    const { result, scrollBy } = runSavedRead(['60', '50', '40'], [['80', '79'], ['79', '75', '60'], ['60', '50', '40']]);
    expect((await result).posts.map(({ remoteId }) => remoteId)).toEqual(['80', '79', '75', '60', '50', '40']);
    expect(scrollBy).toHaveBeenCalledTimes(2);
  });

  it.each([{ frontier: ['60', '50', '40'] }, { frontier: [] }, { frontier: ['bad input', '60', '50'] }])(
    'still performs the bounded scan without ordered overlap (%j)',
    async ({ frontier }) => {
      const { result, scrollBy } = runSavedRead(frontier, [['50', '40', '60'], ['55', '45']]);
      expect((await result).matchedFrontier).toBe(false);
      expect(scrollBy).toHaveBeenCalledTimes(5);
    },
  );
});
