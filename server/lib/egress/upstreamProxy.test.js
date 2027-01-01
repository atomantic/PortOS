import { describe, it, expect } from 'vitest';
import { bypassesProxy, upstreamProxyFromEnv } from './upstreamProxy.js';

describe('upstreamProxyFromEnv', () => {
  it('takes the highest layer that sets a proxy, in the CLI\'s own variable order', () => {
    expect(upstreamProxyFromEnv({}, null, undefined, { ALL_PROXY: 'http://all.example.com' })).toBeNull();
    expect(upstreamProxyFromEnv({ HTTP_PROXY: 'http://a.example.com' }, { https_proxy: 'http://b.example.com' }).url.hostname).toBe('a.example.com');
    expect(upstreamProxyFromEnv({ HTTPS_PROXY: 'http://upper.example.com', https_proxy: 'http://lower.example.com' }).url.hostname).toBe('lower.example.com');
  });

  it('lets an empty value turn an outer proxy off', () => {
    expect(upstreamProxyFromEnv({ HTTPS_PROXY: '' }, { HTTPS_PROXY: 'http://proxy.example.com' })).toBeNull();
  });

  it('decodes credentials, accepts a bare host and keeps the exclusions of any layer', () => {
    expect(upstreamProxyFromEnv({ HTTPS_PROXY: 'https://user:p%40ss@proxy.example.com:8443' }, { NO_PROXY: '.example.org' }))
      .toMatchObject({ credential: 'user:p@ss', noProxy: '.example.org' });
    const bare = upstreamProxyFromEnv({ HTTPS_PROXY: 'proxy.example.com:3128' });
    expect(bare).toMatchObject({ credential: null, noProxy: '' });
    expect(bare.url.href).toBe('http://proxy.example.com:3128/');
  });

  it.each(['socks5://user:hunter2@proxy.example.com', 'http://user:hunter2%zz@proxy.example.com', 'http://user:hunter2@:bad'])(
    'refuses %s without quoting it', (HTTPS_PROXY) => {
      let message = '';
      try { upstreamProxyFromEnv({ HTTPS_PROXY }); } catch (error) { message = error.message; }
      expect(message).toMatch(/proxy/);
      expect(message).not.toContain('hunter2');
    });
});

describe('bypassesProxy', () => {
  it.each([
    ['https://api.example.com/', 'example.com', true],
    ['https://api.example.com/', '*.example.com:443', true],
    ['http://api.example.com/', 'example.com:443', false],
    ['https://notexample.com/', 'example.com', false],
    ['https://a.example.org/', 'x.test, *', true],
    ['https://a.example.org/', '', false],
  ])('%s against "%s" is %s', (href, exclusions, expected) => {
    expect(bypassesProxy(new URL(href), exclusions)).toBe(expected);
  });
});
