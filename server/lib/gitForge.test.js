import { describe, it, expect } from 'vitest';
import {
  parseGitRemote,
  pickGhAccountForOwner,
  detectForgeCli,
  parsePullRequestUrl,
  canonicalGithubPullRequestUrl,
  sameGithubPullRequestUrl
} from './gitForge.js';

describe('parseGitRemote', () => {
  it('parses GitHub SSH urls', () => {
    expect(parseGitRemote('git@github.com:atomantic/PortOS.git')).toEqual({ host: 'github.com', owner: 'atomantic' });
    expect(parseGitRemote('git@github.com:atomantic/PortOS')).toEqual({ host: 'github.com', owner: 'atomantic' });
  });

  it('parses GitHub HTTPS urls', () => {
    expect(parseGitRemote('https://github.com/atomantic/PortOS.git')).toEqual({ host: 'github.com', owner: 'atomantic' });
    expect(parseGitRemote('https://github.com/atomantic/PortOS')).toEqual({ host: 'github.com', owner: 'atomantic' });
  });

  it('parses GitLab SSH and HTTPS urls (including subgroup paths)', () => {
    expect(parseGitRemote('git@gitlab.com:my-group/my-project.git')).toEqual({ host: 'gitlab.com', owner: 'my-group' });
    expect(parseGitRemote('https://gitlab.com/my-group/sub/proj.git')).toEqual({ host: 'gitlab.com', owner: 'my-group' });
    expect(parseGitRemote('git@gitlab.example.com:team/repo.git')).toEqual({ host: 'gitlab.example.com', owner: 'team' });
  });

  it('returns null for empty, null, or malformed input', () => {
    expect(parseGitRemote('')).toBeNull();
    expect(parseGitRemote(null)).toBeNull();
    expect(parseGitRemote(undefined)).toBeNull();
    expect(parseGitRemote('github.com:atomantic/PortOS')).toBeNull();
    expect(parseGitRemote('git@github.com:noslash')).toBeNull();
  });
});

describe('detectForgeCli', () => {
  it('routes github.com to gh', () => {
    expect(detectForgeCli('github.com')).toBe('gh');
  });

  it('routes gitlab.com and self-hosted gitlab to glab', () => {
    expect(detectForgeCli('gitlab.com')).toBe('glab');
    expect(detectForgeCli('gitlab.example.com')).toBe('glab');
    expect(detectForgeCli('GitLab.Internal.Co')).toBe('glab');
  });

  it('defaults to gh for unknown non-empty hosts, returns unknown for falsy hosts', () => {
    expect(detectForgeCli('bitbucket.org')).toBe('gh');
    expect(detectForgeCli(null)).toBe('unknown');
    expect(detectForgeCli(undefined)).toBe('unknown');
    expect(detectForgeCli('')).toBe('unknown');
  });
});

describe('pickGhAccountForOwner', () => {
  it('matches owner to account case-insensitively', () => {
    expect(pickGhAccountForOwner('atomantic', ['atomantic', 'ExampleBot'])).toBe('atomantic');
    expect(pickGhAccountForOwner('Atomantic', ['atomantic', 'ExampleBot'])).toBe('atomantic');
    expect(pickGhAccountForOwner('examplebot', ['atomantic', 'ExampleBot'])).toBe('ExampleBot');
    expect(pickGhAccountForOwner('EXAMPLEBOT', ['atomantic', 'ExampleBot'])).toBe('ExampleBot');
  });

  it('returns null when no account matches the owner', () => {
    expect(pickGhAccountForOwner('someorg', ['atomantic', 'ExampleBot'])).toBeNull();
  });

  it('returns null with empty inputs', () => {
    expect(pickGhAccountForOwner('atomantic', [])).toBeNull();
    expect(pickGhAccountForOwner('atomantic', null)).toBeNull();
    expect(pickGhAccountForOwner(null, ['atomantic'])).toBeNull();
    expect(pickGhAccountForOwner('', ['atomantic'])).toBeNull();
  });
});

describe('parsePullRequestUrl', () => {
  it('parses GitHub PR URLs', () => {
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/185')).toEqual({
      host: 'github.com', owner: 'atomantic', repo: 'PortOS', number: 185
    });
    expect(parsePullRequestUrl('http://github.example.com/org/repo/pull/1')).toEqual({
      host: 'github.example.com', owner: 'org', repo: 'repo', number: 1
    });
  });

  it('parses GitLab MR URLs', () => {
    expect(parsePullRequestUrl('https://gitlab.com/group/project/-/merge_requests/42')).toEqual({
      host: 'gitlab.com', owner: 'group', repo: 'project', number: 42
    });
  });

  it('parses GitLab MR URLs with subgroups (owner = full group path)', () => {
    expect(parsePullRequestUrl('https://gitlab.com/group/subgroup/project/-/merge_requests/7')).toEqual({
      host: 'gitlab.com', owner: 'group/subgroup', repo: 'project', number: 7
    });
    expect(parsePullRequestUrl('https://gitlab.example.com/g1/g2/g3/proj/-/merge_requests/100')).toEqual({
      host: 'gitlab.example.com', owner: 'g1/g2/g3', repo: 'proj', number: 100
    });
  });

  it('tolerates trailing path segments and query/hash fragments', () => {
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/186/files')).toEqual({
      host: 'github.com', owner: 'atomantic', repo: 'PortOS', number: 186
    });
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/186/commits/abc')).toEqual({
      host: 'github.com', owner: 'atomantic', repo: 'PortOS', number: 186
    });
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/186?diff=split')).toEqual({
      host: 'github.com', owner: 'atomantic', repo: 'PortOS', number: 186
    });
    expect(parsePullRequestUrl('https://gitlab.com/group/sub/proj/-/merge_requests/9/diffs')).toEqual({
      host: 'gitlab.com', owner: 'group/sub', repo: 'proj', number: 9
    });
  });

  it('returns null for invalid input', () => {
    expect(parsePullRequestUrl(null)).toBeNull();
    expect(parsePullRequestUrl('')).toBeNull();
    expect(parsePullRequestUrl(undefined)).toBeNull();
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS')).toBeNull();
    expect(parsePullRequestUrl('not a url')).toBeNull();
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/notanumber')).toBeNull();
    expect(parsePullRequestUrl('https://github.com/atomantic/PortOS/pull/0')).toBeNull();
  });

  it('rejects GitHub URLs with extra path segments before /pull/ (no silent mis-parse)', () => {
    expect(parsePullRequestUrl('https://github.com/owner/repo/extra/pull/1')).toBeNull();
    expect(parsePullRequestUrl('https://github.com/owner/repo/extra/more/pull/1')).toBeNull();
  });

  it('rejects non-http(s) protocols, empty hosts, and explicit ports', () => {
    expect(parsePullRequestUrl('file:///atomantic/PortOS/pull/1')).toBeNull();
    expect(parsePullRequestUrl('ftp://github.com/atomantic/PortOS/pull/1')).toBeNull();
    expect(parsePullRequestUrl('javascript:alert(1)')).toBeNull();
    expect(parsePullRequestUrl('https://github.com:8443/atomantic/PortOS/pull/1')).toBeNull();
    expect(parsePullRequestUrl('http://gitlab.example.com:9000/group/proj/-/merge_requests/1')).toBeNull();
  });
});

describe('exact GitHub PR identity', () => {
  const canonical = 'https://github.com/example/repo/pull/17';
  it('folds only hostname and repo identity casing', () => {
    expect(canonicalGithubPullRequestUrl('https://GITHUB.COM/Example/RePo/pull/17')).toBe(canonical);
    expect(sameGithubPullRequestUrl(canonical, 'https://GITHUB.COM/Example/RePo/pull/17')).toBe(true);
  });
  it.each([
    'http://github.com/example/repo/pull/17',
    'https://github.com:443/example/repo/pull/17',
    'https://user@github.com/example/repo/pull/17',
    'https://github.com/example/repo/pull/17/files',
    'https://github.com/example/repo/pull/17?x=1',
    'https://github.com/example/repo/pull/17#comment',
    'https://github.com/example/repo/pull/017',
    'https://github.com/example/repo/pull/18',
    'https://github.com/example/repo/Pull/17',
    'https://example.com/example/repo/pull/17',
    'https://github.com/example/repo/pull/17\n',
  ])('does not match a different or noncanonical PR URL: %s', value => {
    expect(sameGithubPullRequestUrl(canonical, value)).toBe(false);
  });
});
