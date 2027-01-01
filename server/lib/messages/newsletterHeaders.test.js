import { describe, expect, it } from 'vitest';
import { parseNewsletterHeaders, unsubscribeMethod } from './newsletterHeaders.js';

const ONE_CLICK = 'List-Unsubscribe=One-Click';
const SIGNATURE = 'v=1; a=rsa-sha256; d=example.com; s=key1;\r\n h=from:subject:list-unsubscribe:list-unsubscribe-post; bh=x=;\r\n b=AbCd1234\r\n efgh==';
const AUTH = 'mx.google.com;\r\n       dkim=pass header.i=@example.com header.s=key1 header.b=AbCd1234;\r\n       spf=pass (google.com: domain of a@example.com) smtp.mailfrom=a@example.com';

const list = (fields) => Object.entries(fields).flatMap(([name, value]) => [value].flat().map(entry => ({ name, value: entry })));
const parse = (unsubscribe, extra = {}) => parseNewsletterHeaders(list({ 'List-Unsubscribe': unsubscribe, ...extra }));
const signed = (extra = {}) => parse('<https://example.com/u?t=1>', {
  'List-Unsubscribe-Post': ONE_CLICK, 'Authentication-Results': AUTH, 'DKIM-Signature': SIGNATURE, ...extra,
});

describe('List-Unsubscribe addresses', () => {
  it('keeps "no header" apart from "header without a usable address"', () => {
    expect(parseNewsletterHeaders([])).toBeNull();
    expect(parseNewsletterHeaders(undefined)).toBeNull();
    expect(parse('')).toEqual({ listId: null, url: null, mailto: null, oneClick: false });
  });

  it('reads several links from one header and prefers https', () => {
    const parsed = parse('(Leave) <mailto:leave@example.com?subject=stop>, <http://example.com/a,b>, <https://example.com/u>');
    expect(parsed).toMatchObject({ url: 'https://example.com/u', mailto: { to: 'leave@example.com', subject: 'stop', body: '' } });
    expect(unsubscribeMethod(parsed)).toEqual({ type: 'link', destination: 'example.com', url: 'https://example.com/u' });
  });

  it('joins folded headers, also inside a link', () => {
    expect(parse('<https://example.com/very/\r\n\tlong?t=1>,\r\n <mailto:leave@\r\n example.com>'))
      .toMatchObject({ url: 'https://example.com/very/long?t=1', mailto: { to: 'leave@example.com' } });
  });

  it('decodes percent-encoded addresses and keeps a plus sign', () => {
    expect(parse('<mailto:leave%2Btoken%3D9@example.com?Subject=Stop%20this+now&body=Line%201%0D%0ALine%202>').mailto)
      .toEqual({ to: 'leave+token=9@example.com', subject: 'Stop this+now', body: 'Line 1\nLine 2' });
    expect(parse('<mailto:?to=leave%40example.com>').mailto).toMatchObject({ to: 'leave@example.com', subject: 'unsubscribe' });
  });

  it.each([
    ['a bare line break in the header', '<mailto:leave@example.com>\r\nBcc: victim@example.com'],
    ['a folded header inside the link', '<mailto:leave@example.com\r\n Bcc: victim@example.com>'],
    ['an encoded line break in the subject', '<mailto:leave@example.com?subject=stop%0D%0ABcc:%20victim@example.com>'],
    ['an encoded line feed in the address', '<mailto:leave@example.com%0ABcc:victim@example.com>'],
    ['a NUL in the body', '<mailto:leave@example.com?body=a%00b>'],
  ])('drops an address with %s', (_name, header) => {
    expect(unsubscribeMethod(parse(header))).toBeNull();
  });

  it('writes to one recipient only and ignores copies', () => {
    expect(parse('<mailto:a@example.com,b@example.com>').mailto).toBeNull();
    expect(parse('<mailto:a@example.com?to=b@example.com>').mailto).toBeNull();
    expect(parse('<mailto:a@example.com?cc=b@example.com&bcc=c@example.com>').mailto).toEqual({ to: 'a@example.com', subject: 'unsubscribe', body: '' });
  });

  it.each([
    'https://example.com/u', '<not a link>', '<javascript:alert(1)>', '<file:///etc/hosts>', '<https://user:pass@example.com/>',
    '<mailto:%E0%A4%A@example.com>', '<mailto:Example <a@example.com>>', '<mailto:a@example.com?subject=%ZZ>', '<mailto:"a b"@example.com>',
    '<https://localhost/u>', '<http://router/reboot>', '<http://192.168.1.1/reboot>', '<https://[::1]/>', '<http://169.254.169.254/>',
    `<https://example.com/${'a'.repeat(5000)}>`, `<https://example.com/>${' '.repeat(17000)}x`,
  ])('ignores the malformed or unsafe value %s', (header) => {
    expect(unsubscribeMethod(parse(header))).toBeNull();
  });

  it('offers the email request only when there is no web address', () => {
    expect(unsubscribeMethod(parse('<mailto:leave@example.com>'))).toEqual({
      type: 'email', destination: 'leave@example.com', to: 'leave@example.com', subject: 'unsubscribe', body: '',
    });
    expect(unsubscribeMethod(null)).toBeNull();
  });

  it('reads the list id with or without a description', () => {
    expect(parse('', { 'List-Id': 'Example News <News.Example.com>' }).listId).toBe('news.example.com');
    expect(parse('', { 'List-Id': 'news.example.com' }).listId).toBe('news.example.com');
    expect(parse('', { 'List-Id': 'Example News' }).listId).toBeNull();
  });
});

describe('one-click requests (RFC 8058)', () => {
  it('needs both headers, https and a DKIM pass that covers them', () => {
    expect(signed().oneClick).toBe(true);
    expect(unsubscribeMethod(signed())).toMatchObject({ type: 'one-click', destination: 'example.com' });
    expect(signed({ 'List-Unsubscribe': '<http://example.com/u>' }).oneClick).toBe(false);
  });

  it.each([
    ['the Post header is missing', { 'List-Unsubscribe-Post': [] }],
    ['the Post header says something else', { 'List-Unsubscribe-Post': 'List-Unsubscribe=Maybe' }],
    ['an unsubscribe header is repeated', { 'List-Unsubscribe-Post': [ONE_CLICK, ONE_CLICK] }],
    ['there is no result', { 'Authentication-Results': [] }],
    ['DKIM failed', { 'Authentication-Results': AUTH.replace('dkim=pass', 'dkim=fail') }],
    ['another server wrote the result', { 'Authentication-Results': AUTH.replace('mx.google.com', 'mx.example.com') }],
    ['the host only starts like Gmail', { 'Authentication-Results': AUTH.replace('mx.google.com', 'mx.google.com.example.com') }],
    ['the sender forged a pass below the real result', { 'Authentication-Results': ['mx.google.com; dkim=fail header.i=@example.com header.b=AbCd1234', AUTH] }],
    ['the pass only appears in a comment', { 'Authentication-Results': 'mx.google.com; spf=pass (x; dkim=pass header.i=@example.com header.b=AbCd1234; y) smtp.mailfrom=a@example.com' }],
    ['the pass only appears in quoted text', { 'Authentication-Results': 'mx.google.com; spf=pass smtp.mailfrom="x; dkim=pass header.i=@example.com header.b=AbCd1234;"@example.com' }],
    ['a comment never ends', { 'Authentication-Results': `${AUTH}; x=y (` }],
    ['the signature does not cover the headers', { 'DKIM-Signature': SIGNATURE.replace(':list-unsubscribe-post', '') }],
    ['the verified signature is not the covering one', { 'DKIM-Signature': SIGNATURE.replace('AbCd1234', 'Other123') }],
    ['the verified domain is not the signing one', { 'DKIM-Signature': SIGNATURE.replace('d=example.com', 'd=example.net') }],
    ['two signatures match and one does not cover them', { 'DKIM-Signature': [SIGNATURE, SIGNATURE.replace(':list-unsubscribe:', ':')] }],
  ])('is refused when %s', (_name, headers) => {
    expect(signed(headers).oneClick).toBe(false);
  });

  it('accepts a covering signature beside one that does not cover the headers', () => {
    const other = SIGNATURE.replace('d=example.com', 'd=mailer.example.net').replace('AbCd1234', 'Zz991234').replace(/h=.*;/, 'h=from;');
    const both = AUTH.replace('spf=', 'dkim=pass header.i=@mailer.example.net header.s=key1 header.b=Zz991234;\r\n spf=');
    expect(signed({ 'DKIM-Signature': [other, SIGNATURE], 'Authentication-Results': both }).oneClick).toBe(true);
  });
});
