import { describe, expect, it } from 'vitest';
import { matchesHttpsOriginHost, matchesTargetOrigin } from './cdpOriginMatch.js';

describe('matchesHttpsOriginHost', () => {
  const outlookHosts = ['outlook.office.com', 'outlook.office365.com', 'substrate.office.com'];

  it('matches legitimate HTTPS provider URLs (including case differences and default :443)', () => {
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail/', 'outlook.office.com')).toBe(true);
    expect(matchesHttpsOriginHost('https://OUTLOOK.OFFICE.COM/mail/inbox', 'outlook.office.com')).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office.com:443/mail/', 'outlook.office.com')).toBe(true);
    expect(matchesHttpsOriginHost('https://substrate.office.com/api/v2/me', outlookHosts)).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office365.com/owa/', new Set(outlookHosts))).toBe(true);
    expect(matchesHttpsOriginHost('https://teams.microsoft.com/v2/', 'teams.microsoft.com')).toBe(true);
  });

  it('rejects lookalike hostnames, subdomains, and userinfo spoofing', () => {
    expect(matchesHttpsOriginHost('https://outlook.office.com.attacker.test/', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://evil-outlook.office.com/', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://sub.outlook.office.com/', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://outlook.office.com@attacker.test/', outlookHosts)).toBe(false);
  });

  it('rejects hostnames appearing only in path, query, or fragment', () => {
    expect(matchesHttpsOriginHost('https://attacker.test/outlook.office.com', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://attacker.test/?q=outlook.office.com', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://attacker.test/#outlook.office.com', outlookHosts)).toBe(false);
  });

  it('rejects non-HTTPS schemes and non-default HTTPS ports', () => {
    expect(matchesHttpsOriginHost('http://outlook.office.com/mail/', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('javascript://outlook.office.com/%0aalert(1)', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('data:text/html,outlook.office.com', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('file:///outlook.office.com/mail/', outlookHosts)).toBe(false);
    expect(matchesHttpsOriginHost('https://outlook.office.com:8443/mail/', outlookHosts)).toBe(false);
  });

  it('enforces optional pathPrefix on segment boundaries', () => {
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail', 'outlook.office.com', { pathPrefix: '/mail' })).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail/', 'outlook.office.com', { pathPrefix: '/mail' })).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail/inbox', 'outlook.office.com', { pathPrefix: '/mail' })).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office.com/mailbox', 'outlook.office.com', { pathPrefix: '/mail' })).toBe(false);
    expect(matchesHttpsOriginHost('https://outlook.office.com/calendar', 'outlook.office.com', { pathPrefix: '/mail' })).toBe(false);
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail/inbox', 'outlook.office.com', { pathPrefix: '/mail/' })).toBe(true);
    expect(matchesHttpsOriginHost('https://outlook.office.com/mail', 'outlook.office.com', { pathPrefix: '/mail/' })).toBe(false);
  });

  it('rejects malformed, empty, and non-string inputs', () => {
    expect(matchesHttpsOriginHost('', 'outlook.office.com')).toBe(false);
    expect(matchesHttpsOriginHost(null, 'outlook.office.com')).toBe(false);
    expect(matchesHttpsOriginHost(undefined, 'outlook.office.com')).toBe(false);
    expect(matchesHttpsOriginHost('not a url', 'outlook.office.com')).toBe(false);
    expect(matchesHttpsOriginHost('https://outlook.office.com/', null)).toBe(false);
  });
});

describe('matchesTargetOrigin', () => {
  it('matches exact HTTPS origins and rejects spoofs, scheme downgrades, and port mismatches', () => {
    const target = 'https://outlook.office.com/mail/';
    expect(matchesTargetOrigin('https://outlook.office.com/mail/inbox', target)).toBe(true);
    expect(matchesTargetOrigin('https://outlook.office.com:443/calendar', target)).toBe(true);
    expect(matchesTargetOrigin('https://outlook.office.com/mail/', new URL(target))).toBe(true);
    expect(matchesTargetOrigin('https://outlook.office.com.attacker.test/mail/', target)).toBe(false);
    expect(matchesTargetOrigin('https://attacker.test/outlook.office.com', target)).toBe(false);
    expect(matchesTargetOrigin('https://attacker.test/?q=outlook.office.com', target)).toBe(false);
    expect(matchesTargetOrigin('http://outlook.office.com/mail/', target)).toBe(false);
    expect(matchesTargetOrigin('javascript://outlook.office.com/%0aalert(1)', target)).toBe(false);
    expect(matchesTargetOrigin('https://outlook.office.com:8443/mail/', target)).toBe(false);
  });

  it('allows explicit loopback HTTP targets while rejecting non-loopback HTTP targets', () => {
    expect(matchesTargetOrigin('http://localhost:5554/dashboard', 'http://localhost:5554/')).toBe(true);
    expect(matchesTargetOrigin('http://127.0.0.1:5555/api', 'http://127.0.0.1:5555/')).toBe(true);
    expect(matchesTargetOrigin('http://[::1]:5555/api', 'http://[::1]:5555/')).toBe(true);
    expect(matchesTargetOrigin('http://localhost:5555/dashboard', 'http://localhost:5554/')).toBe(false);
    expect(matchesTargetOrigin('http://127.0.0.1:5554/dashboard', 'http://localhost:5554/')).toBe(false);
    expect(matchesTargetOrigin('http://outlook.office.com/mail/', 'http://outlook.office.com/mail/')).toBe(false);
  });
});
