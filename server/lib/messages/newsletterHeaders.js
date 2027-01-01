/**
 * Parse a newsletter's unsubscribe headers (RFC 2369, RFC 8058, RFC 6068) into the small field cached with a message.
 *
 * Every value here is written by the sender. Nothing that reaches a mail header or a URL leaves this
 * module before it is validated, and anything malformed or ambiguous is dropped, never repaired.
 *
 * `message.newsletter` has three states: absent means the headers were not read yet, `null` means the
 * message has no `List-Unsubscribe` header, and an object means it has one, even if no address in it is usable.
 */
import { normalizeEmail } from '../messageRecipientEmail.js';
import { isPublicPinnedHost } from '../safeUrlFetch.js';

/** What a metadata-only Gmail read must ask for. */
export const NEWSLETTER_HEADERS = Object.freeze([
  'List-Unsubscribe', 'List-Unsubscribe-Post', 'List-Id', 'Authentication-Results', 'DKIM-Signature',
]);

const GMAIL_AUTHSERV_ID = 'mx.google.com';
const MAX_HEADER_LENGTH = 16_384;
const MAX_URL_LENGTH = 4096;
const MAX_SUBJECT_LENGTH = 500;
const MAX_BODY_LENGTH = 2000;
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`, 'i');

// Each instance of a header, unfolded. A line break that is not folding, or any
// other control character, makes the value null.
function headerValues(headers, name) {
  return (Array.isArray(headers) ? headers : [])
    .filter(header => typeof header?.name === 'string' && header.name.toLowerCase() === name.toLowerCase())
    .map(({ value }) => {
      if (typeof value !== 'string' || value.length > MAX_HEADER_LENGTH) return null;
      const unfolded = value.replace(/\r?\n(?=[ \t])/g, '').replaceAll('\t', ' ').trim();
      return CONTROL.test(unfolded) ? null : unfolded;
    });
}

// The value of a header that may appear once. A second instance is ambiguous: a
// DKIM signature can cover one of them and leave the other open to change.
const singleHeader = (headers, name) => {
  const values = headerValues(headers, name);
  return values.length === 1 ? values[0] : null;
};

function percentDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseWebUrl(raw) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  // A link into the user's own network is never an unsubscribe page, and the
  // browser would open it with the user's local access.
  if (!/[.:]/.test(url.hostname) || !isPublicPinnedHost(url.hostname)) return null;
  return url.href.length <= MAX_URL_LENGTH ? url.href : null;
}

// One recipient only. `cc` and `bcc` are ignored, so a sender cannot make the
// user write to anyone but the address on screen.
function parseMailto(raw) {
  const [path, ...rest] = raw.slice('mailto:'.length).split('?');
  const fields = new Map();
  for (const pair of rest.join('?').split('&')) {
    const split = pair.indexOf('=');
    if (split < 1) continue;
    const key = pair.slice(0, split).toLowerCase();
    if (!fields.has(key)) fields.set(key, percentDecode(pair.slice(split + 1)));
  }
  const recipients = [percentDecode(path), fields.get('to')].filter(value => value !== '' && value !== undefined);
  if (recipients.length !== 1 || !ADDRESS.test(recipients[0] ?? '')) return null;
  const subject = fields.get('subject') ?? (fields.has('subject') ? null : '');
  const body = (fields.get('body') ?? (fields.has('body') ? null : ''))?.replace(/\r\n?/g, '\n') ?? null;
  if (subject === null || CONTROL.test(subject) || subject.length > MAX_SUBJECT_LENGTH) return null;
  if (body === null || CONTROL.test(body.replaceAll('\n', '')) || body.length > MAX_BODY_LENGTH) return null;
  // Gmail delivery lowercases recipients; show the address the request goes to.
  return { to: normalizeEmail(recipients[0]), subject: subject.trim() || 'unsubscribe', body };
}

function parseListId(value) {
  const id = (value?.match(/<([^<>]*)>\s*$/)?.[1] ?? value)?.trim().toLowerCase();
  return id && id.length <= 255 && !/[\s<>]/.test(id) ? id : null;
}

// Split an Authentication-Results value on `;` outside quoted strings and
// comments, which can repeat text the sender chose. Unbalanced input yields nothing.
function splitAuthResults(value) {
  const parts = [''];
  let comment = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    let char = value[i];
    const escaped = char === '\\' && (quoted || comment > 0);
    if (escaped) char = value[++i] ?? '';
    else if (quoted && char === '"') { quoted = false; continue; }
    else if (!quoted && char === '(') { comment++; continue; }
    else if (!quoted && comment && char === ')') { comment--; continue; }
    else if (!quoted && !comment && char === '"') { quoted = true; continue; }
    else if (!quoted && !comment && char === ';') { parts.push(''); continue; }
    if (comment || (quoted && char === ' ')) continue;
    parts[parts.length - 1] += char;
  }
  return quoted || comment ? [] : parts.map(part => part.trim().split(/ +/));
}

function parseDkimSignature(value) {
  const tags = Object.fromEntries((value ?? '').split(';').map(tag => {
    const split = tag.indexOf('=');
    return [tag.slice(0, split).trim().toLowerCase(), tag.slice(split + 1).replace(/\s/g, '')];
  }));
  return { b: tags.b ?? '', domain: (tags.d ?? '').toLowerCase(), signed: (tags.h ?? '').toLowerCase().split(':') };
}

/**
 * Whether Gmail verified a DKIM signature that covers both unsubscribe headers (RFC 8058 section 4).
 *
 * Only the topmost `Authentication-Results` counts, and only if Gmail wrote it: receivers add theirs above
 * what the sender sent. Gmail names the signature it verified by domain and the first characters of its
 * `b=` value, which finds the matching `DKIM-Signature` and so the list of headers it covers.
 */
function hasCoveringDkimPass(headers) {
  const [authserv, ...results] = splitAuthResults(headerValues(headers, 'Authentication-Results')[0] ?? '');
  if (authserv?.[0].toLowerCase() !== GMAIL_AUTHSERV_ID) return false;
  const signatures = headerValues(headers, 'DKIM-Signature').map(parseDkimSignature);
  return results.some(([verdict, ...properties]) => {
    if (verdict.toLowerCase() !== 'dkim=pass') return false;
    const property = name => properties.find(entry => entry.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
    const prefix = property('header.b');
    const domain = (property('header.d') || property('header.i').split('@').pop()).toLowerCase();
    if (prefix.length < 8 || !domain) return false;
    const verified = signatures.filter(signature => signature.domain && signature.b.startsWith(prefix)
      && (domain === signature.domain || domain.endsWith(`.${signature.domain}`)));
    return verified.length > 0 && verified.every(({ signed }) =>
      signed.includes('list-unsubscribe') && signed.includes('list-unsubscribe-post'));
  });
}

/** The cached `newsletter` field for a Gmail header list, or null when the message has no `List-Unsubscribe`. */
export function parseNewsletterHeaders(headers) {
  if (headerValues(headers, 'List-Unsubscribe').length === 0) return null;
  // Whitespace inside the brackets comes from folding and is not part of the address (RFC 2369).
  const links = [...(singleHeader(headers, 'List-Unsubscribe') ?? '').matchAll(/<([^<>]*)>/g)]
    .map(([, link]) => link.replace(/\s/g, ''));
  const urls = links.map(parseWebUrl).filter(Boolean);
  const url = urls.find(link => link.startsWith('https:')) ?? urls[0] ?? null;
  return {
    listId: parseListId(singleHeader(headers, 'List-Id')),
    url,
    mailto: links.filter(link => /^mailto:/i.test(link)).map(parseMailto).find(Boolean) ?? null,
    oneClick: url?.startsWith('https:') === true
      && singleHeader(headers, 'List-Unsubscribe-Post')?.toLowerCase() === 'list-unsubscribe=one-click'
      && hasCoveringDkimPass(headers),
  };
}

/**
 * How to leave a list, and where the request goes: `one-click` (PortOS posts), `link` (the user's browser
 * opens it), `email` (only when the sender gives no web address), or null when no address is usable.
 */
export function unsubscribeMethod(newsletter) {
  if (newsletter?.url) {
    return { type: newsletter.oneClick ? 'one-click' : 'link', destination: new URL(newsletter.url).host, url: newsletter.url };
  }
  if (newsletter?.mailto) return { type: 'email', destination: newsletter.mailto.to, ...newsletter.mailto };
  return null;
}
