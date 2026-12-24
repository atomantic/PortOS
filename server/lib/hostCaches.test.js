import { describe, expect, it } from 'vitest';
import { isAbsolute, relative } from 'node:path';
import { isHostCacheBusy, resolveHostCaches } from './hostCaches.js';

const cache = (id) => resolveHostCaches({ home: '/home/example', platform: 'darwin' }).find((entry) => entry.id === id);

describe('host cache allowlist', () => {
  it.each(['darwin', 'linux', 'win32'])('keeps every %s location at least two folders below home', (platform) => {
    const caches = resolveHostCaches({ home: '/home/example', platform });
    expect(caches.length).toBeGreaterThan(0);
    for (const { path } of caches) {
      const inside = relative('/home/example', path);
      expect(isAbsolute(inside) || inside.startsWith('..')).toBe(false);
      expect(inside.split(/[\\/]/).length).toBeGreaterThanOrEqual(2);
    }
  });

  it.each([
    ['cache:uv', '/opt/homebrew/bin/uv sync'],
    ['cache:uv', 'uvx example-server'],
    ['cache:npm', 'node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci'],
    ['cache:npm', 'npm install left-pad'],
    ['cache:pip', 'python3 -m pip install example'],
    ['cache:homebrew', '/bin/bash /opt/homebrew/Library/Homebrew/brew.sh upgrade'],
    ['cache:go-build', '/usr/local/go/bin/go build ./...'],
    ['cache:grype', 'grype dir:.'],
    ['cache:xcode-derived-data', '/Applications/Xcode.app/Contents/MacOS/Xcode'],
    ['cache:xcode-derived-data', '/usr/bin/xcodebuild -scheme Example'],
  ])('treats %s as in use while "%s" runs', (id, command) => {
    expect(isHostCacheBusy(cache(id), ['/sbin/launchd', command])).toBe(true);
  });

  it.each([
    ['cache:npm', 'npm run pregate'],
    ['cache:npm', 'npm exec example-mcp'],
    ['cache:uv', '/usr/bin/uvicorn app:main'],
    ['cache:go-build', '/usr/local/bin/mongo run'],
    ['cache:xcode-derived-data', '/Applications/Example.app/Contents/MacOS/Example'],
  ])('leaves %s available while "%s" runs', (id, command) => {
    expect(isHostCacheBusy(cache(id), [command])).toBe(false);
  });

  it('treats a process running from inside the cache as using it', () => {
    const derivedData = cache('cache:xcode-derived-data');
    expect(isHostCacheBusy(derivedData, [`${derivedData.path}/Example/Build/Products/Debug/Example.app/Contents/MacOS/Example`])).toBe(true);
  });

  it('counts an unreadable process list as in use', () => {
    expect(isHostCacheBusy(cache('cache:uv'), null)).toBe(true);
  });
});
