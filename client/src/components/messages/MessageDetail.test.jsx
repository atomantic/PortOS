import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  createMessageDraft: vi.fn(),
  executeMessageAction: vi.fn(),
  generateMessageDraft: vi.fn(),
  getMessageThread: vi.fn().mockResolvedValue({ messages: [] }),
  getSettings: vi.fn().mockResolvedValue({}),
  refreshMessage: vi.fn(),
  updateMessageDraft: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));

vi.mock('../../services/apiMessages.js', () => ({
  createMessageDraft: api.createMessageDraft,
  executeMessageAction: api.executeMessageAction,
  generateMessageDraft: api.generateMessageDraft,
  getMessageThread: api.getMessageThread,
  refreshMessage: api.refreshMessage,
  updateMessageDraft: api.updateMessageDraft,
}));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const MessageDetail = (await import('./MessageDetail')).default;

const baseMessage = {
  id: 'msg-1',
  accountId: 'acct-1',
  subject: 'Hello',
  from: { name: 'Alice', email: 'alice@example.com' },
  to: [{ email: 'bob@example.com' }],
  date: '2026-09-25T12:00:00.000Z',
  bodyFull: true,
};

function renderMessage(message, accounts = [{ id: 'acct-1', name: 'Personal', type: 'outlook', supportsBodyRefresh: true }]) {
  return render(
    <MessageDetail
      message={message}
      accounts={accounts}
      onBack={() => {}}
    />,
  );
}

describe('MessageDetail AI Reply tone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.generateMessageDraft.mockResolvedValue(undefined);
  });

  it('defers to the saved server tone during and after a failed settings read', async () => {
    const settings = Promise.withResolvers();
    api.getSettings.mockReturnValueOnce(settings.promise);
    renderMessage(baseMessage);

    const reply = screen.getByRole('button', { name: 'AI Reply' });
    await userEvent.click(reply);
    expect(api.generateMessageDraft.mock.calls[0][0]).not.toHaveProperty('useVoice');

    await act(async () => settings.reject(new Error('Settings unavailable')));
    await userEvent.click(reply);
    expect(api.generateMessageDraft.mock.calls[1][0]).not.toHaveProperty('useVoice');
  });

  it.each([true, false])('keeps an explicit %s choice when settings arrive late', async (choice) => {
    const settings = Promise.withResolvers();
    api.getSettings.mockReturnValueOnce(settings.promise);
    renderMessage(baseMessage);

    await userEvent.click(screen.getByRole('button', { name: /Conversational tone OFF/ }));
    if (!choice) await userEvent.click(screen.getByRole('button', { name: /Conversational tone ON/ }));
    await act(async () => settings.resolve({ messages: { voiceMode: !choice } }));

    expect(screen.getByRole('button', { name: new RegExp(`Conversational tone ${choice ? 'ON' : 'OFF'}`) })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'AI Reply' }));
    expect(api.generateMessageDraft).toHaveBeenCalledWith(expect.objectContaining({ useVoice: choice }));
  });

  it('uses the saved display default and clears the override for a different message', async () => {
    api.getSettings.mockResolvedValueOnce({ messages: { voiceMode: true } });
    const { rerender } = renderMessage(baseMessage);
    await userEvent.click(await screen.findByRole('button', { name: /Conversational tone ON/ }));
    expect(screen.getByRole('button', { name: /Conversational tone OFF/ })).toBeInTheDocument();

    rerender(<MessageDetail message={{ ...baseMessage, id: 'msg-2' }} accounts={[{ id: 'acct-1' }]} onBack={() => {}} />);
    expect(screen.getByRole('button', { name: /Conversational tone ON/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'AI Reply' }));
    expect(api.generateMessageDraft.mock.calls[0][0]).not.toHaveProperty('useVoice');
  });
});

describe('MessageDetail Teams reply recipients', () => {
  const accounts = [{ id: 'acct-1', type: 'teams' }];

  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['Reply', api.createMessageDraft, 'Manual reply'],
    ['AI Reply', api.updateMessageDraft, 'Generated reply'],
  ])('requires a valid email when saving a Teams draft from %s', async (action, saveDraft, replyBody) => {
    if (action === 'AI Reply') api.generateMessageDraft.mockResolvedValueOnce({ id: 'draft-1', body: replyBody });
    saveDraft.mockResolvedValueOnce({ id: 'draft-1' });
    renderMessage({ ...baseMessage, from: { name: 'Alice', email: '' } }, accounts);

    await userEvent.click(screen.getByRole('button', { name: action }));
    const recipient = await screen.findByRole('textbox', { name: 'Recipient email' });
    const save = screen.getByRole('button', { name: 'Save Draft' });
    expect(save).toBeDisabled();
    fireEvent.change(recipient, { target: { value: 'Alice' } });
    expect(save).toBeDisabled();
    expect(saveDraft).not.toHaveBeenCalled();

    const body = screen.getByRole('textbox', { name: 'Reply message body' });
    if (action === 'Reply') fireEvent.change(body, { target: { value: replyBody } });
    fireEvent.change(recipient, { target: { value: 'Alice@Example.com' } });
    await userEvent.click(save);
    const fields = { to: ['alice@example.com'], subject: 'Re: Hello', body: replyBody };
    if (action === 'AI Reply') expect(saveDraft).toHaveBeenCalledWith('draft-1', fields);
    else expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({ ...fields, accountId: 'acct-1', replyToMessageId: 'msg-1' }));
    expect(screen.queryByRole('textbox', { name: 'Recipient email' })).not.toBeInTheDocument();
  });

  it('uses a known Teams sender address without requiring manual entry', async () => {
    api.createMessageDraft.mockResolvedValueOnce({ id: 'draft-1' });
    renderMessage(baseMessage, accounts);
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.queryByRole('textbox', { name: 'Recipient email' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Reply message body' }), 'Manual reply');
    await userEvent.click(screen.getByRole('button', { name: 'Save Draft' }));
    expect(api.createMessageDraft).toHaveBeenCalledWith(expect.objectContaining({ to: ['alice@example.com'] }));
  });
});

it.each([
  ['Reply', api.createMessageDraft],
  ['AI Reply', api.updateMessageDraft],
])('saves a Telegram %s without email addressing fields', async (action, saveDraft) => {
  api.createMessageDraft.mockClear();
  api.updateMessageDraft.mockClear();
  if (action === 'AI Reply') api.generateMessageDraft.mockResolvedValueOnce({ id: 'bridge-draft', body: 'Chat reply' });
  saveDraft.mockResolvedValueOnce({ id: 'bridge-draft' });
  renderMessage({ ...baseMessage, threadId: 'telegram:42' }, [{ id: 'acct-1', type: 'telegram' }]);

  await userEvent.click(screen.getByRole('button', { name: action }));
  if (action === 'Reply') await userEvent.type(screen.getByRole('textbox', { name: 'Reply message body' }), 'Chat reply');
  await userEvent.click(screen.getByRole('button', { name: 'Save Draft' }));

  if (action === 'AI Reply') expect(saveDraft).toHaveBeenCalledWith('bridge-draft', { body: 'Chat reply' });
  else expect(saveDraft).toHaveBeenCalledWith({
    accountId: 'acct-1', replyToMessageId: 'msg-1', threadId: 'telegram:42', generatedBy: 'manual', body: 'Chat reply',
  });
});

it.each([
  [{ type: 'teams' }, false, false],
  [{ type: 'teams', actions: [] }, false, false],
  [{ type: 'gmail', actions: [] }, false, false],
  [{ type: 'gmail', actions: ['archive'] }, true, false],
  [{ type: 'outlook' }, true, true],
])('renders only supported detail actions for %j', async (account, archive, remove) => {
  renderMessage(baseMessage, [{ id: 'acct-1', ...account }]);
  await act(async () => {});
  expect(Boolean(screen.queryByRole('button', { name: 'Archive' }))).toBe(archive);
  expect(Boolean(screen.queryByRole('button', { name: 'Delete' }))).toBe(remove);
});

it.each([
  ['gmail', false],
  ['outlook', true],
  ['teams', false],
  ['missing', false],
])('offers body refresh only for a supported message account (%s)', async (type, supported) => {
  const otherAccount = { id: 'other-account', type: 'outlook', supportsBodyRefresh: true };
  const accounts = type === 'missing' ? [otherAccount] : [
    otherAccount,
    { id: baseMessage.accountId, type, supportsBodyRefresh: supported },
  ];
  renderMessage({ ...baseMessage, bodyFull: false, bodyText: 'Message preview' }, accounts);
  await act(async () => {});
  expect(screen.getByText('Message preview')).toBeInTheDocument();
  expect(Boolean(screen.queryByRole('button', { name: 'Refresh' }))).toBe(supported);
  expect(Boolean(screen.queryByText('Preview only — re-sync for full content'))).toBe(supported);
});

function emailFrame() {
  return screen.getByTitle('Email content');
}

function iframeCsp() {
  const meta = emailFrame().contentDocument.head.querySelector('meta[http-equiv="Content-Security-Policy"]');
  return meta?.getAttribute('content') || '';
}

describe('MessageDetail SafeHtmlBody', () => {
  beforeEach(() => {
    // Happy DOM 21 disables iframe loading, including the blank document.
    // Supply only an inert writable document; keep remote frame loading disabled.
    const documents = new WeakMap();
    vi.spyOn(HTMLIFrameElement.prototype, 'contentDocument', 'get').mockImplementation(function () {
      if (!documents.has(this)) documents.set(this, document.implementation.createHTMLDocument(''));
      return documents.get(this);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps email formatting while dropping sender-controlled document and request settings', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: [
        '<meta http-equiv="refresh" content="invalid">',
        '<meta name="referrer" content="unsafe-url">',
        '<link rel="dns-prefetch" href="https://example.invalid">',
        '<link rel="preconnect" href="https://example.invalid">',
        '<base href="https://example.invalid">',
        '<iframe srcdoc="Nested text"></iframe>',
        '<script type="text/plain">Script data</script>',
        '<svg><title>Image description</title></svg>',
        '<p style="text-align: center">Hello <strong>Bob</strong></p>',
        '<img/onload="" src="cid:inline-image" referrerpolicy="unsafe-url">',
        '<a href="&#106;avascript:" id="unsupported-link">Label</a>',
        '<a href="https://example.invalid/" ping="https://example.invalid/ping">Read more</a>',
      ].join(''),
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    const frame = emailFrame();
    const { head, body } = frame.contentDocument;
    expect(frame).toHaveAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(head.querySelectorAll('meta[name="referrer"]')).toHaveLength(1);
    expect(head.querySelector('meta[name="referrer"]').getAttribute('content')).toBe('no-referrer');
    expect(frame.contentDocument.querySelector('meta[http-equiv="refresh"], link, base, iframe, script, svg')).toBeNull();
    expect(body.querySelector('meta')).toBeNull();
    for (const directive of ['base-uri', 'form-action', 'object-src', 'frame-src']) {
      expect(iframeCsp().split('; ')).toContain(`${directive} 'none'`);
    }
    expect(body.querySelector('p').style.textAlign).toBe('center');
    expect(body.querySelector('strong').textContent).toBe('Bob');
    expect(body.querySelector('img').getAttribute('src')).toBe('cid:inline-image');
    expect(body.querySelector('img').hasAttribute('onload')).toBe(false);
    expect(body.querySelector('img').hasAttribute('referrerpolicy')).toBe(false);
    expect(body.querySelector('#unsupported-link').hasAttribute('href')).toBe(false);
    expect(body.querySelector('a[href="https://example.invalid/"]').hasAttribute('ping')).toBe(false);
  });

  it('parses incomplete element names without joining them after removing blocked elements', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<p>Keep this text</p><me<meta>ta><sc<script></script>ript><sv<svg></svg>g>',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    const { body } = emailFrame().contentDocument;
    expect(body.querySelector('meta, script, svg')).toBeNull();
    expect(body.querySelector('p').textContent).toBe('Keep this text');
  });

  it('blocks remote images by default via a restrictive CSP and shows the opt-in notice', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<p>Hi</p><img src="https://example.com/pixel.gif" alt="">',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(iframeCsp()).not.toMatch(/img-src[^;]*https:/);
    expect(iframeCsp()).toMatch(/img-src\s+data:\s+cid:/);
    expect(await screen.findByText('Remote images blocked')).toBeInTheDocument();
  });

  it('blocks a remote background-image and @import in inline/style content', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<style>@import url(https://evil.example/track.css);</style>'
        + '<div style="background:url(https://evil.example/pixel.gif)">hi</div>',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(screen.getByText('Remote images blocked')).toBeInTheDocument();
  });

  it('widens img-src to https: only for this message after "Load remote images" is clicked', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<img src="https://example.com/pixel.gif" alt="">',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));

    await waitFor(() => expect(iframeCsp()).toMatch(/img-src[^;]*https:/));
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });

  it('does not carry a "load remote images" opt-in over to different content in a reused instance', async () => {
    const { rerender } = renderMessage({
      ...baseMessage,
      bodyHtml: '<img src="https://example.com/pixel.gif" alt="">',
    });
    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await waitFor(() => expect(iframeCsp()).toMatch(/img-src[^;]*https:/));

    // Same component tree, different message content — as if a list item's
    // key were reused (refreshed body, or a different message rendered in
    // the same position) rather than remounted.
    rerender(
      <MessageDetail
        message={{ ...baseMessage, bodyHtml: '<img src="https://tracker.example/pixel.gif" alt="">' }}
        accounts={[{ id: 'acct-1', name: 'Personal', type: 'outlook', supportsBodyRefresh: true }]}
        onBack={() => {}}
      />,
    );

    await waitFor(() => expect(iframeCsp()).not.toMatch(/img-src[^;]*https:/));
    expect(await screen.findByText('Remote images blocked')).toBeInTheDocument();
  });

  it('shows no remote-content notice for a body with only inline data: images and plain formatting', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<p>Hi <b>Bob</b></p><img src="data:image/png;base64,AAAA" alt="">',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });

  it('normalizes external http/https anchors and areas while stripping target/rel and neutralizing unapproved links', async () => {
    const sameOriginUrl = `${window.location.origin}/settings`;
    renderMessage({
      ...baseMessage,
      bodyHtml: [
        '<a id="https-link" href="https://example.invalid/docs" target="_self" rel="opener">Docs</a>',
        '<a id="http-link" href="http://example.invalid/legacy" target="named" rel="opener">Legacy</a>',
        '<a id="proto-rel-link" href="//attacker.invalid/pwn" target="_blank" rel="opener">ProtoRel</a>',
        '<a id="rel-link" href="/api/settings" target="_blank" rel="opener">Rel</a>',
        `<a id="same-origin-link" href="${sameOriginUrl}" target="_blank" rel="opener">SameOrigin</a>`,
        '<a id="cred-link" href="https://user:pass@attacker.invalid/pwn" target="_blank" rel="opener">Cred</a>',
        '<a id="data-link" href="data:text/html,hi" target="_blank" rel="opener">Data</a>',
        '<a id="fragment-link" href="#section-1" target="_blank" rel="opener">Jump</a>',
        '<a id="mailto-link" href="mailto:alice@example.invalid" target="_blank" rel="opener">Email</a>',
        '<a id="tel-link" href="tel:+15551234567" target="_blank" rel="opener">Call</a>',
        '<a id="js-link" href="javascript:alert(1)" target="_blank" rel="opener">Bad</a>',
        '<map name="m">',
        '<area id="https-area" shape="rect" coords="0,0,10,10" href="https://example.invalid/map" target="_self" rel="opener">',
        '<area id="proto-rel-area" shape="rect" coords="10,0,20,10" href="//attacker.invalid/map" target="_blank" rel="opener">',
        '<area id="cred-area" shape="rect" coords="20,0,30,10" href="https://user@attacker.invalid/map" target="_blank" rel="opener">',
        '</map>',
      ].join(''),
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    const { body } = emailFrame().contentDocument;

    for (const id of ['#https-link', '#http-link', '#https-area']) {
      const link = body.querySelector(id);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
    for (const id of ['#fragment-link', '#mailto-link', '#tel-link']) {
      const link = body.querySelector(id);
      expect(link.hasAttribute('href')).toBe(true);
      expect(link.hasAttribute('target')).toBe(false);
      expect(link.hasAttribute('rel')).toBe(false);
    }
    for (const id of ['#proto-rel-link', '#rel-link', '#same-origin-link', '#cred-link', '#data-link', '#js-link', '#proto-rel-area', '#cred-area']) {
      const link = body.querySelector(id);
      expect(link.hasAttribute('href')).toBe(false);
      expect(link.hasAttribute('target')).toBe(false);
      expect(link.hasAttribute('rel')).toBe(false);
    }
  });

  it.each([
    ['<style> https: background image', '<style>.hero { background-image: url("https://example.invalid/hero.png"); }</style><div class="hero">Hello</div>'],
    ['HTTPS video poster', '<video poster="https://example.invalid/poster.jpg"></video>'],
    ['picture source srcset', '<picture><source srcset="https://example.invalid/hero.webp 1x"><img src="data:image/png;base64,AAAA" alt=""></picture>'],
    ['image input src', '<input type="image" src="https://example.invalid/btn.png" alt="Go">'],
    ['DPR2 bare HTTPS candidate in image-set()', '<div style=\'background-image: image-set("data:image/png;base64,AAAA" 1x, "https://example.invalid/dpr2.png" 2x)\'>Hi</div>'],
    ['DPR2 bare HTTPS candidate in <style> -webkit-image-set()', '<style>.dpr { background-image: -webkit-image-set(url("data:image/png;base64,AAAA") 1x, "https://example.invalid/dpr2.png" 2x); }</style><div class="dpr">Hi</div>'],
  ])('shows the opt-in notice for %s admitted by img-src https:', async (_label, bodyHtml) => {
    renderMessage({ ...baseMessage, bodyHtml });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(await screen.findByText('Remote images blocked')).toBeInTheDocument();
  });

  it('preserves valid inline data-URI srcset while stripping same-origin srcset candidates', async () => {
    const dataPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    renderMessage({
      ...baseMessage,
      bodyHtml: [
        `<img id="inline-srcset" srcset="${dataPng} 1x, ${dataPng} 2x" alt="Inline">`,
        `<picture><source id="inline-source" srcset="${dataPng} 1x, ${dataPng} 2x"><img src="${dataPng}" alt="Pic"></picture>`,
        `<img id="mixed-srcset" srcset="/api/secret.png 1x, ${dataPng} 2x" alt="Mixed">`,
      ].join(''),
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    const { body } = emailFrame().contentDocument;
    expect(body.querySelector('#inline-srcset').getAttribute('srcset')).toBe(`${dataPng} 1x, ${dataPng} 2x`);
    expect(body.querySelector('#inline-source').getAttribute('srcset')).toBe(`${dataPng} 1x, ${dataPng} 2x`);
    expect(body.querySelector('#mixed-srcset').getAttribute('srcset')).toBe(`${dataPng} 2x`);
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });

  it('neutralizes relative and same-origin CSS url() and image-set() references in inline and <style> CSS', async () => {
    const sameOriginUrl = `${window.location.origin}/api/secret.png`;
    renderMessage({
      ...baseMessage,
      bodyHtml: [
        `<style>.rel { background-image: url(/api/secret.png); } .abs { background-image: url("${sameOriginUrl}"); } .esc { background-image: \\75 rl(\\2f api/escaped.png); }</style>`,
        '<div id="inline-rel" style="color: red; background-image: url(/api/inline.png)">Rel</div>',
        '<div id="inline-set" style="background-image: image-set(\'/api/set.png\' 1x)">Set</div>',
      ].join(''),
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    const { body } = emailFrame().contentDocument;
    const styleText = body.querySelector('style').textContent;
    expect(styleText).not.toContain('/api/secret.png');
    expect(styleText).not.toContain('escaped.png');
    expect(body.querySelector('#inline-rel').getAttribute('style')).toContain('none');
    expect(body.querySelector('#inline-rel').getAttribute('style')).not.toContain('/api/inline.png');
    expect(body.querySelector('#inline-set').getAttribute('style')).toContain('none');
    expect(body.querySelector('#inline-set').getAttribute('style')).not.toContain('/api/set.png');
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });

  it('strips unresolved dynamic CSS image URLs such as image-set(var(--img) 1x) and pins CSP img-src to explicitly vetted external HTTPS origins', async () => {
    const sameOriginUrl = `${window.location.origin}/api/local.gif`;
    renderMessage({
      ...baseMessage,
      bodyHtml: [
        '<style>',
        '.local-var { --img: "/api/synthetic-local-var.gif"; background-image: image-set(var(--img) 1x); }',
        '.ext-var { --img: "https://unvetted.invalid/var.gif"; background-image: image-set(var(--img) 1x); }',
        '.esc-var { --img: "/api/esc.gif"; background-image: \\69 mage-set(\\76 ar(--img) 1x); }',
        '.mixed { --img: "/api/mixed.gif"; background-image: image-set(var(--img) 1x, "https://assets.invalid/bg.png" 2x); }',
        '.other-fn { --img: "/api/other.gif"; background-image: image(var(--img)); }',
        '</style>',
        '<div id="inline-var" style=\'--img: "/api/synthetic-local-var.gif"; background-image: image-set(var(--img) 1x)\'></div>',
        `<img src="${sameOriginUrl}" alt="">`,
        '<img src="https://cdn.invalid/hero.png" alt="Hero">',
      ].join(''),
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(iframeCsp()).toContain('img-src data: cid:;');

    const { body } = emailFrame().contentDocument;
    const styleText = body.querySelector('style').textContent;
    expect(styleText).not.toContain('image-set(var(--img)');
    expect(styleText).not.toContain('\\76 ar(--img)');
    expect(styleText).not.toContain('image(var(--img))');
    expect(styleText).toContain('image-set("https://assets.invalid/bg.png" 2x)');
    expect(body.querySelector('#inline-var').getAttribute('style')).toContain('background-image: none');

    fireEvent.click(await screen.findByRole('button', { name: 'Load remote images' }));
    await waitFor(() => {
      const csp = iframeCsp();
      expect(csp).toContain('img-src data: cid: https://assets.invalid https://cdn.invalid;');
      expect(csp).not.toMatch(/img-src[^;]*\shttps:[\s;]/);
      expect(csp).not.toContain(window.location.origin);
      expect(csp).not.toContain('https://unvetted.invalid');
    });
  });

  it('shows no opt-in notice and strips dynamic image-set(var(--img) 1x) when no static vetted HTTPS image exists', async () => {
    renderMessage({
      ...baseMessage,
      bodyHtml: '<div id="only-var" style=\'--img: "https://unvetted.invalid/var-only.gif"; background-image: image-set(var(--img) 1x)\'>Hi</div>',
    });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(emailFrame().contentDocument.body.querySelector('#only-var').getAttribute('style')).toContain('background-image: none');
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });

  it.each([
    ['http:// image', '<img src="http://example.invalid/pixel.gif" alt="">'],
    ['protocol-relative image on HTTP origin', '<img src="//example.invalid/pixel.gif" alt="">'],
    ['http:// CSS background', '<div style="background:url(http://example.invalid/bg.png)">hi</div>'],
    ['remote stylesheet link', '<link rel="stylesheet" href="https://example.invalid/style.css"><p>Hi</p>'],
    ['CSS @import rule', '<style>@import url(https://example.invalid/track.css);</style><p>Hi</p>'],
    ['remote video/source media without poster', '<video src="https://example.invalid/clip.mp4"><source src="https://example.invalid/clip.webm"></video>'],
  ])('does not show the remote-images notice for %s that opt-in does not unblock', async (_label, bodyHtml) => {
    renderMessage({ ...baseMessage, bodyHtml });

    await waitFor(() => expect(iframeCsp()).toContain("default-src 'none'"));
    expect(screen.queryByText('Remote images blocked')).not.toBeInTheDocument();
  });
});

describe('MessageDetail thread load', () => {
  const threaded = { ...baseMessage, threadId: 'thr-1', bodyText: 'Hello body' };

  it('shows a load error with Retry, still shows the message, and loads the thread on retry', async () => {
    api.getMessageThread.mockRejectedValueOnce(new Error('Thread unavailable'));
    renderMessage(threaded);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the conversation — Thread unavailable');
    expect(screen.getByText('Hello body')).toBeTruthy();
    expect(screen.queryByText(/messages$/)).toBeNull();

    api.getMessageThread.mockResolvedValueOnce({ messages: [
      { id: 'm1', from: { name: 'Alice' }, bodyText: 'First', bodyFull: true },
      { id: 'm2', from: { name: 'Bob' }, bodyText: 'Second', bodyFull: true },
    ] });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Second')).toBeTruthy();
    expect(screen.getByText('2 messages')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});


describe('MessageDetail refresh ordering', () => {
  const threaded = { ...baseMessage, threadId: 'thr-1', bodyText: 'Original message' };
  const fresh = [
    { ...threaded, bodyText: 'Fresh first' },
    { ...threaded, id: 'msg-2', bodyText: 'Fresh second' },
  ];
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getMessageThread.mockResolvedValue({ messages: [] });
    api.refreshMessage.mockResolvedValue(fresh);
  });

  it('supersedes an outstanding thread read after refresh and ignores its late snapshot', async () => {
    const initial = deferred();
    const reconciliation = deferred();
    api.getMessageThread.mockReturnValueOnce(initial.promise).mockReturnValueOnce(reconciliation.promise);
    renderMessage(threaded);
    await waitFor(() => expect(api.getMessageThread).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getMessageThread).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Fresh second')).toBeInTheDocument();
    await act(async () => reconciliation.resolve({ messages: fresh }));
    expect(screen.getByText('Fresh second')).toBeInTheDocument();
    await act(async () => initial.resolve({ messages: [{ ...threaded, bodyText: 'Stale body' }] }));
    expect(screen.getByText('Fresh second')).toBeInTheDocument();
    expect(screen.queryByText('Stale body')).not.toBeInTheDocument();
  });

  it('keeps confirmed thread content visible with retry after reconciliation failure', async () => {
    const initial = deferred();
    api.getMessageThread.mockReturnValueOnce(initial.promise)
      .mockRejectedValueOnce(new Error('Reconciliation unavailable'))
      .mockResolvedValueOnce({ messages: fresh });
    renderMessage(threaded);
    await waitFor(() => expect(api.getMessageThread).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reconciliation unavailable');
    expect(screen.getByText('Fresh first')).toBeInTheDocument();
    expect(screen.getByText('Fresh second')).toBeInTheDocument();
    expect(screen.getByText('2 messages')).toBeInTheDocument();
    await act(async () => initial.resolve({ messages: [] }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Fresh second')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    { accountId: 'acct-2', threadId: 'thr-1' },
    { accountId: 'acct-1', threadId: 'thr-2' },
  ])('drops refresh completion after switching to $accountId/$threadId', async (identity) => {
    const refresh = deferred();
    api.refreshMessage.mockReturnValueOnce(refresh.promise);
    const { rerender } = renderMessage(threaded);
    expect(await screen.findByText('Original message')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const next = { ...threaded, ...identity, bodyText: 'Selected thread' };
    rerender(<MessageDetail message={next} accounts={[{ id: next.accountId, type: 'outlook', supportsBodyRefresh: true }]} onBack={() => {}} />);
    expect(await screen.findByText('Selected thread')).toBeInTheDocument();
    await act(async () => refresh.resolve(fresh));
    expect(screen.getByText('Selected thread')).toBeInTheDocument();
    expect(screen.queryByText('Fresh first')).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh second')).not.toBeInTheDocument();
    expect(api.getMessageThread).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it('updates a ready thread immediately without another list read', async () => {
    api.getMessageThread.mockResolvedValueOnce({ messages: [threaded] });
    renderMessage(threaded);
    expect(await screen.findByText('Original message')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Fresh second')).toBeInTheDocument();
    expect(api.getMessageThread).toHaveBeenCalledTimes(1);
  });
});

describe('MessageDetail async action and AI reply lifetime guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getMessageThread.mockResolvedValue({ messages: [] });
  });

  it('does not call onBack when an archive action resolves after unmount', async () => {
    const pending = Promise.withResolvers();
    api.executeMessageAction.mockReturnValueOnce(pending.promise);
    const onBack = vi.fn();
    const { unmount } = render(
      <MessageDetail
        message={baseMessage}
        accounts={[{ id: 'acct-1', name: 'Personal', type: 'outlook' }]}
        onBack={onBack}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(api.executeMessageAction).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => pending.resolve({ success: true }));
    expect(onBack).not.toHaveBeenCalled();
  });

  it('drops a late AI reply and resets reply composer state when switching messages', async () => {
    const pending = Promise.withResolvers();
    api.generateMessageDraft.mockReturnValueOnce(pending.promise);
    const accounts = [{ id: 'acct-1', name: 'Personal', type: 'outlook' }];
    const { rerender } = renderMessage(baseMessage, accounts);

    await userEvent.click(screen.getByRole('button', { name: 'AI Reply' }));
    expect(api.generateMessageDraft).toHaveBeenCalledTimes(1);

    rerender(
      <MessageDetail
        message={{ ...baseMessage, id: 'msg-2', subject: 'Second message' }}
        accounts={accounts}
        onBack={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: 'AI Reply' })).toBeEnabled();

    await act(async () => pending.resolve({ id: 'draft-from-msg-1', body: 'Stale reply for msg 1' }));
    expect(screen.queryByRole('textbox', { name: 'Reply message body' })).not.toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

it('offers no AI Reply on a receive-only account', async () => {
  renderMessage(baseMessage, [{ id: 'acct-1', type: 'whatsapp', canSend: false }]);
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'AI Reply' })).not.toBeInTheDocument();
});
