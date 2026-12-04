import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir, homedir } from 'os';
import path from 'path';
import { Readable } from 'stream';

const state = vi.hoisted(() => ({
  fakeHome: '',
  readdirError: null,
  readStreamError: null,
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    homedir: () => state.fakeHome || actual.homedir(),
  };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readdir: (...args) => (state.readdirError ? Promise.reject(state.readdirError) : actual.readdir(...args)),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createReadStream: (...args) => {
      if (!state.readStreamError) return actual.createReadStream(...args);
      const err = state.readStreamError;
      return new Readable({
        read() {
          this.destroy(err);
        },
      });
    },
  };
});

import {
  decodeMimeWords,
  parseAddressList,
  parseHeaderLines,
  headerValue,
  parseGmailLabels,
  resolveMboxInstant,
  gmailDirection,
  mboxMessageToCandidate,
  createMboxLineReader,
  parseMboxText,
  resolveMboxFiles,
  importGmailMbox,
} from './gmailMboxImport.js';
import { cleanMessageId } from '../lib/emailMessageId.js';
import { gmailConversationThreadKey } from '../lib/gmailThreadKey.js';

describe('gmailMboxImport — pure helpers', () => {
  describe('decodeMimeWords', () => {
    it('passes plain text through unchanged', () => {
      expect(decodeMimeWords('Hello world')).toBe('Hello world');
    });
    it('decodes a base64 (B) UTF-8 encoded word', () => {
      // "Héllo" as UTF-8 base64
      const enc = `=?UTF-8?B?${Buffer.from('Héllo', 'utf-8').toString('base64')}?=`;
      expect(decodeMimeWords(enc)).toBe('Héllo');
    });
    it('decodes a quoted-printable (Q) encoded word with _ as space', () => {
      expect(decodeMimeWords('=?UTF-8?Q?Hi_there=21?=')).toBe('Hi there!');
    });
    it('joins adjacent encoded words without the separating whitespace', () => {
      const a = `=?UTF-8?B?${Buffer.from('foo', 'utf-8').toString('base64')}?=`;
      const b = `=?UTF-8?B?${Buffer.from('bar', 'utf-8').toString('base64')}?=`;
      expect(decodeMimeWords(`${a} ${b}`)).toBe('foobar');
    });
    it('returns empty string for null/undefined', () => {
      expect(decodeMimeWords(null)).toBe('');
      expect(decodeMimeWords(undefined)).toBe('');
    });
  });

  describe('parseAddressList', () => {
    it('parses name + angle-bracket email', () => {
      expect(parseAddressList('Jane Doe <jane@example.com>')).toEqual([
        { name: 'Jane Doe', email: 'jane@example.com' },
      ]);
    });
    it('keeps a comma inside a quoted display name intact', () => {
      expect(parseAddressList('"Doe, John" <john@x.com>, jane@y.com')).toEqual([
        { name: 'Doe, John', email: 'john@x.com' },
        { email: 'jane@y.com' },
      ]);
    });
    it('lowercases the email and decodes an encoded display name', () => {
      const enc = `=?UTF-8?B?${Buffer.from('Björk', 'utf-8').toString('base64')}?=`;
      expect(parseAddressList(`${enc} <BJORK@Example.COM>`)).toEqual([
        { name: 'Björk', email: 'bjork@example.com' },
      ]);
    });
    it('drops tokens with no usable email', () => {
      expect(parseAddressList('Just A Name, real@x.com')).toEqual([{ email: 'real@x.com' }]);
    });
    it('returns [] for empty input', () => {
      expect(parseAddressList('')).toEqual([]);
    });
  });

  describe('parseHeaderLines + headerValue', () => {
    it('unfolds a folded header continuation line', () => {
      const headers = parseHeaderLines(['Subject: hello', '  world', 'From: a@b.com']);
      expect(headerValue(headers, 'subject')).toBe('hello world');
      expect(headerValue(headers, 'From')).toBe('a@b.com');
    });
    it('is case-insensitive and returns the first occurrence', () => {
      const headers = parseHeaderLines(['Received: one', 'Received: two']);
      expect(headerValue(headers, 'received')).toBe('one');
    });
    it('returns empty string for an absent header', () => {
      expect(headerValue(parseHeaderLines(['X: y']), 'z')).toBe('');
    });
  });

  describe('parseGmailLabels', () => {
    it('splits and trims a comma-separated label list', () => {
      expect(parseGmailLabels('Inbox, Important, Category Personal')).toEqual([
        'Inbox', 'Important', 'Category Personal',
      ]);
    });
    it('returns [] for empty input', () => {
      expect(parseGmailLabels('')).toEqual([]);
    });
  });

  describe('resolveMboxInstant', () => {
    it('parses an RFC-2822 date with explicit offset', () => {
      expect(resolveMboxInstant('Mon, 15 Jan 2024 18:30:45 -0800')).toBe('2024-01-16T02:30:45.000Z');
    });
    it('returns null for an unparseable date', () => {
      expect(resolveMboxInstant('not a date')).toBeNull();
      expect(resolveMboxInstant('')).toBeNull();
    });
  });

  describe('cleanMessageId', () => {
    it('strips surrounding angle brackets', () => {
      expect(cleanMessageId('<abc123@mail.gmail.com>')).toBe('abc123@mail.gmail.com');
    });
  });

  describe('gmailDirection', () => {
    it('is sent when the Gmail labels include Sent', () => {
      expect(gmailDirection(['Inbox', 'Sent'], 'x@y.com', [])).toBe('sent');
    });
    it('is sent when the From matches a self email even without the label', () => {
      expect(gmailDirection(['Inbox'], 'me@gmail.com', ['ME@gmail.com'])).toBe('sent');
    });
    it('defaults to received', () => {
      expect(gmailDirection(['Inbox'], 'friend@x.com', ['me@gmail.com'])).toBe('received');
    });
  });
});

describe('gmailMboxImport — mboxMessageToCandidate', () => {
  const headerLines = [
    'Message-ID: <abc@mail.gmail.com>',
    'Date: Mon, 15 Jan 2024 18:30:45 -0800',
    'Subject: Weekend plans',
    'From: Alice <alice@example.com>',
    'To: Me <me@gmail.com>, Bob <bob@example.com>',
    'X-Gmail-Labels: Inbox,Important',
    'X-GM-THRID: 99887766',
  ];

  it('maps a received message with metadata + no body', () => {
    const c = mboxMessageToCandidate(headerLines, { selfEmails: ['me@gmail.com'] });
    expect(c).toMatchObject({
      source: 'gmail',
      kind: 'message.received',
      happenedAt: '2024-01-16T02:30:45.000Z',
      title: 'Weekend plans',
      dedupeKey: 'gmail:abc@mail.gmail.com',
    });
    expect(c.metadata).toMatchObject({ messageId: 'abc@mail.gmail.com', threadId: '99887766', direction: 'received' });
    expect(c.metadata.labels).toEqual(['Inbox', 'Important']);
  });

  it('derives the live-sync thread key from a 64-bit X-GM-THRID without losing precision', () => {
    // 1784257377736189945 is past 2^53, so a Number conversion would hash the wrong hex id.
    const lines = [...headerLines.filter((l) => !l.startsWith('X-GM-THRID')), 'X-GM-THRID: 1784257377736189945'];
    const c = mboxMessageToCandidate(lines, { selfEmails: ['me@gmail.com'] });
    expect(c.legacyGmailMatch).toEqual({ threadKey: gmailConversationThreadKey('18c2f4a1b3d5e7f9'), fromEmail: 'alice@example.com' });
    expect(c.metadata.threadId).toBe('1784257377736189945');
  });

  it('offers no legacy match for a malformed X-GM-THRID or a message without a Message-ID', () => {
    const malformed = [...headerLines.filter((l) => !l.startsWith('X-GM-THRID')), 'X-GM-THRID: 18c2f4a1b3d5e7f9'];
    expect(mboxMessageToCandidate(malformed).legacyGmailMatch).toBeUndefined();
    const noId = headerLines.filter((l) => !l.startsWith('Message-ID'));
    expect(mboxMessageToCandidate(noId).legacyGmailMatch).toBeUndefined();
  });

  it('excludes the self email from participants', () => {
    const c = mboxMessageToCandidate(headerLines, { selfEmails: ['me@gmail.com'] });
    const emails = c.participants.map((p) => p.email);
    expect(emails).toContain('alice@example.com');
    expect(emails).toContain('bob@example.com');
    expect(emails).not.toContain('me@gmail.com');
  });

  it('classifies a Sent-labeled message as message.sent', () => {
    const sent = [
      'Message-ID: <sent1@mail.gmail.com>',
      'Date: Tue, 16 Jan 2024 09:00:00 +0000',
      'Subject: Re: Weekend plans',
      'From: Me <me@gmail.com>',
      'To: Alice <alice@example.com>',
      'X-Gmail-Labels: Sent',
    ];
    const c = mboxMessageToCandidate(sent, { selfEmails: [] });
    expect(c.kind).toBe('message.sent');
    expect(c.summary).toBe('To: Alice');
  });

  it('reads the Sent label when Gmail encodes the label list for a non-ASCII label', () => {
    const c = mboxMessageToCandidate([
      'Date: Tue, 16 Jan 2024 09:00:00 +0000',
      'From: Me <me@gmail.com>',
      'To: Alice <alice@example.com>',
      'X-Gmail-Labels: =?UTF-8?Q?Sent,Caf=C3=A9?=',
      ' =?UTF-8?Q?,Travel?=',
    ], { selfEmails: [] });
    expect(c.kind).toBe('message.sent');
    expect(c.metadata.labels).toEqual(['Sent', 'Café', 'Travel']);
  });

  it('scopes the fallback hash by thread when Message-ID is absent', () => {
    const noId = headerLines.filter((l) => !l.startsWith('Message-ID'));
    const c = mboxMessageToCandidate(noId, { selfEmails: [] });
    const unscoped = mboxMessageToCandidate(noId.filter((l) => !l.startsWith('X-GM-THRID')));
    expect(unscoped.dedupeKey).toMatch(/^gmail:h:[0-9a-f]{24}$/);
    expect(c.previousGmailFallbackKey).toBe(unscoped.dedupeKey);
    expect(c.dedupeKey).toBe(`${unscoped.dedupeKey}:5f42a96`);
    expect(c.metadata.messageId).toBeNull();
  });

  it('returns null when the Date header is missing/unparseable', () => {
    const noDate = ['From: a@b.com', 'Subject: hi'];
    expect(mboxMessageToCandidate(noDate, {})).toBeNull();
  });

  it('uses (no subject) when the Subject is empty', () => {
    const noSubject = ['Date: Mon, 15 Jan 2024 18:30:45 -0800', 'From: a@b.com'];
    expect(mboxMessageToCandidate(noSubject, {}).title).toBe('(no subject)');
  });
});

describe('gmailMboxImport — mbox stream state machine', () => {
  const MBOX = [
    'From 1234567890@xxx Mon Jan 15 18:30:45 2024',
    'Message-ID: <m1@mail.gmail.com>',
    'Date: Mon, 15 Jan 2024 18:30:45 -0800',
    'Subject: First',
    'From: Alice <alice@example.com>',
    'To: me@gmail.com',
    'X-Gmail-Labels: Inbox',
    '',
    'Body line one.',
    'From here it looks like a header but is body text.', // false "From " inside a body — must NOT split (no preceding blank)
    '',
    'From 9999@yyy Tue Jan 16 09:00:00 2024',
    'Message-ID: <m2@mail.gmail.com>',
    'Date: Tue, 16 Jan 2024 09:00:00 +0000',
    'Subject: Second',
    'From: me@gmail.com',
    'To: Bob <bob@example.com>',
    'X-Gmail-Labels: Sent',
    '',
    'Reply body.',
    '',
  ].join('\n');

  it('parses two messages and does not split on a body line starting with "From "', () => {
    const candidates = parseMboxText(MBOX, { selfEmails: ['me@gmail.com'] });
    expect(candidates).toHaveLength(2);
    expect(candidates[0].dedupeKey).toBe('gmail:m1@mail.gmail.com');
    expect(candidates[0].kind).toBe('message.received');
    expect(candidates[1].dedupeKey).toBe('gmail:m2@mail.gmail.com');
    expect(candidates[1].kind).toBe('message.sent');
  });

  it('createMboxLineReader flushes the final message on end()', () => {
    const seen = [];
    const reader = createMboxLineReader((h) => seen.push(h));
    ['From x', 'Subject: only', 'From: a@b.com'].forEach((l) => reader.push(l));
    expect(seen).toHaveLength(0); // not yet flushed
    reader.end();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(['Subject: only', 'From: a@b.com']);
  });

  it('splits a "From " line only after a blank line (mbox postmark rule)', () => {
    // A "From " line immediately after a non-blank body line is NOT a boundary.
    const text = [
      'From a Mon Jan 15 00:00:00 2024',
      'Date: Mon, 15 Jan 2024 00:00:00 +0000',
      'From: a@b.com',
      '',
      'body',
      'From b Tue Jan 16 00:00:00 2024', // preceded by non-blank "body" → NOT a split
    ].join('\n');
    expect(parseMboxText(text, {})).toHaveLength(1);
  });
});

describe('gmailMboxImport — home path scrubbing on errors', () => {
  beforeAll(() => {
    state.fakeHome = mkdtempSync(path.join(tmpdir(), 'gmail-mbox-home-'));
  });

  afterEach(() => {
    state.readdirError = null;
    state.readStreamError = null;
  });

  afterAll(() => {
    if (state.fakeHome) rmSync(state.fakeHome, { recursive: true, force: true });
    state.fakeHome = '';
  });

  it('scrubs os.homedir() from missing ~/... path errors', async () => {
    const err = await resolveMboxFiles('~/missing/Takeout/All mail.mbox').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('~/missing/Takeout/All mail.mbox');
    expect(err.message).not.toContain(homedir());
  });

  it('scrubs os.homedir() from empty ~/... directory errors', async () => {
    mkdirSync(path.join(state.fakeHome, 'empty-mail'), { recursive: true });
    const err = await resolveMboxFiles('~/empty-mail').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('~/empty-mail');
    expect(err.message).not.toContain(homedir());
  });

  it('scrubs os.homedir() from readdir filesystem errors', async () => {
    const dir = path.join(state.fakeHome, 'locked-mail');
    mkdirSync(dir, { recursive: true });
    state.readdirError = Object.assign(
      new Error(`EACCES: permission denied, scandir '${dir}'`),
      { code: 'EACCES', syscall: 'scandir', path: dir },
    );

    const err = await resolveMboxFiles('~/locked-mail').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('EACCES');
    expect(err.message).toContain('~/locked-mail');
    expect(err.message).not.toContain(homedir());
    expect(err.path).toBe('~/locked-mail');
  });

  it('scrubs os.homedir() from createReadStream filesystem errors', async () => {
    const mboxFile = path.join(state.fakeHome, 'unreadable.mbox');
    writeFileSync(mboxFile, '');
    state.readStreamError = Object.assign(
      new Error(`EACCES: permission denied, open '${mboxFile}'`),
      { code: 'EACCES', syscall: 'open', path: mboxFile },
    );

    const err = await importGmailMbox({ path: '~/unreadable.mbox', dryRun: true }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('EACCES');
    expect(err.message).toContain('~/unreadable.mbox');
    expect(err.message).not.toContain(homedir());
    expect(err.path).toBe('~/unreadable.mbox');
  });
});
