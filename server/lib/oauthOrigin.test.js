import { describe, it, expect } from 'vitest';
import { parseBrowserOrigin } from './oauthOrigin.js';

describe('parseBrowserOrigin', () => {
  it('accepts a bare http(s) origin and refuses anything carrying more than one', () => {
    expect(parseBrowserOrigin('http://localhost:5554')?.origin).toBe('http://localhost:5554');
    expect(parseBrowserOrigin('https://example.com')?.origin).toBe('https://example.com');
    // A trailing slash, a path, a query, credentials and a non-http scheme are
    // all "not an origin" — refused rather than trimmed into one, because the
    // value ends up in `redirect_uri`.
    expect(parseBrowserOrigin('http://localhost:5554/')).toBeNull();
    expect(parseBrowserOrigin('http://localhost:5554/api/spotify')).toBeNull();
    expect(parseBrowserOrigin('http://localhost:5554?next=/x')).toBeNull();
    expect(parseBrowserOrigin('http://user:pass@localhost:5554')).toBeNull();
    expect(parseBrowserOrigin('javascript:alert(1)')).toBeNull();
    expect(parseBrowserOrigin('file:///etc/hosts')).toBeNull();
    expect(parseBrowserOrigin('not a url')).toBeNull();
    expect(parseBrowserOrigin('')).toBeNull();
    expect(parseBrowserOrigin(undefined)).toBeNull();
  });
});
