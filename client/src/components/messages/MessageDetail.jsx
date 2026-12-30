import { messageSender } from './messageSender';
import { useState, useEffect, useRef, useCallback, useMemo, useId } from 'react';
import { isBridgeAccountType } from '../../../../server/lib/messageTransport.js';
import { normalizeEmail } from '../../../../server/lib/messageRecipientEmail.js';
import { ArrowLeft, Reply, Sparkles, Send, RefreshCw, Archive, Trash2, User, ImageOff } from '../icons';
import toast from '../ui/Toast';
import { formatCount, formatDateTime } from '../../lib/formatters';
import { getSettings } from '../../services/apiSystem.js';
import {
  getMessageThread,
  refreshMessage,
  generateMessageDraft,
  updateMessageDraft,
  createMessageDraft,
  executeMessageAction,
} from '../../services/apiMessages.js';
import useListResource from '../../hooks/useListResource';
import ListLoadError from '../ui/ListLoadError';
import { supportedMessageActions } from './messageActionCapabilities';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { isGmailMessage } from '../../lib/aiPrivate';

// Match https: image references that buildContentSecurityPolicy(true) unblocks
// in img-src. The iframe's CSP enforces loading independently of this check.
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_AT_IMPORT_RE = /@import\s+(?:url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)|"[^"]*"|'[^']*')[^;]*(?:;|$)/gi;
const CSS_AT_FONT_FACE_RE = /@font-face\s*\{[^}]*\}/gi;
const CSS_HTTPS_URL_RE = /(?:\burl|\bimage-set)\(\s*["']?https:\/\//i;
const CSS_PROTOCOL_RELATIVE_URL_RE = /(?:\burl|\bimage-set)\(\s*["']?\/\//i;

const BLOCKED_EMAIL_TAGS = 'base, embed, fencedframe, frame, frameset, iframe, link, math, meta, object, portal, script, svg, template';
const BLOCKED_EMAIL_ATTRIBUTES = new Set(['attributionsrc', 'formtarget', 'ping', 'referrerpolicy']);
const EMAIL_URL_ATTRIBUTES = new Set(['action', 'background', 'formaction', 'href', 'poster', 'src']);
const NAVIGABLE_LINK_TAGS = new Set(['A', 'AREA']);
const EXTERNAL_LINK_PROTOCOLS = new Set(['http:', 'https:']);
const DIRECT_LINK_PROTOCOLS = new Set(['mailto:', 'tel:']);

function getDocumentBaseUrl(baseHref = globalThis.location?.href) {
  if (!baseHref) return null;
  const parsed = URL.parse(baseHref);
  if (!parsed || !EXTERNAL_LINK_PROTOCOLS.has(parsed.protocol)) return null;
  return parsed;
}

function isSameOriginUrl(url, baseUrl) {
  return Boolean(baseUrl && baseUrl.origin !== 'null' && url.origin === baseUrl.origin);
}

function isCredentialedUrl(url) {
  return Boolean(url.username || url.password);
}

function resolveImageUrl(value, baseUrl) {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return baseUrl ? URL.parse(trimmed, baseUrl) : URL.parse(trimmed);
}

function isRemoteHttpsImageUrl(value, baseUrl) {
  const parsed = resolveImageUrl(value, baseUrl);
  return Boolean(parsed && parsed.protocol === 'https:');
}

function parseSrcsetUrls(srcset) {
  if (!srcset) return [];
  const urls = [];
  for (const candidate of srcset.split(',')) {
    const url = candidate.trim().split(/\s+/)[0];
    if (url) urls.push(url);
  }
  return urls;
}

function hasRemoteHttpsSrcset(srcset, baseUrl) {
  return parseSrcsetUrls(srcset).some(url => isRemoteHttpsImageUrl(url, baseUrl));
}

function sanitizeImageAttribute(node, attr, baseUrl) {
  const value = node.getAttribute(attr);
  if (!value) return;
  const parsed = resolveImageUrl(value, baseUrl);
  if (parsed && isSameOriginUrl(parsed, baseUrl)) {
    node.removeAttribute(attr);
  }
}

function sanitizeSrcsetAttribute(node, baseUrl) {
  const srcset = node.getAttribute('srcset');
  if (!srcset) return;
  if (parseSrcsetUrls(srcset).some((url) => {
    const parsed = resolveImageUrl(url, baseUrl);
    return Boolean(parsed && isSameOriginUrl(parsed, baseUrl));
  })) {
    node.removeAttribute('srcset');
  }
}

function sanitizeNavigableLink(node, baseUrl) {
  // Always strip sender-supplied target/rel so unapproved or relative links
  // can never open an escaped popup or retain window.opener.
  node.removeAttribute('target');
  node.removeAttribute('rel');

  const rawHref = node.getAttribute('href');
  if (rawHref === null) return;
  const trimmed = rawHref.trim();
  if (!trimmed) {
    node.removeAttribute('href');
    return;
  }
  if (trimmed.startsWith('#')) return;

  // Parse without a base URL so protocol-relative (//...) and relative paths
  // are rejected and made inert rather than resolving against PortOS.
  const parsed = URL.parse(trimmed);
  if (!parsed) {
    node.removeAttribute('href');
    return;
  }
  if (DIRECT_LINK_PROTOCOLS.has(parsed.protocol)) return;
  if (
    EXTERNAL_LINK_PROTOCOLS.has(parsed.protocol)
    && !isCredentialedUrl(parsed)
    && !isSameOriginUrl(parsed, baseUrl)
  ) {
    node.setAttribute('href', parsed.href);
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
    return;
  }
  node.removeAttribute('href');
}

function sanitizeEmailHtml(html, baseHref) {
  // Template parsing is inert. Discard sender-controlled metadata and embedded
  // documents here, then move the sanitized nodes without parsing them again.
  const template = document.createElement('template');
  template.innerHTML = html;
  const { content } = template;
  const baseUrl = getDocumentBaseUrl(baseHref);
  content.querySelectorAll(BLOCKED_EMAIL_TAGS).forEach(node => node.remove());
  for (const node of content.querySelectorAll('*')) {
    for (const { name, value } of Array.from(node.attributes)) {
      if (name.startsWith('on') || BLOCKED_EMAIL_ATTRIBUTES.has(name) ||
          (EMAIL_URL_ATTRIBUTES.has(name) && URL.parse(value)?.protocol === 'javascript:')) {
        node.removeAttribute(name);
      }
    }
    if (NAVIGABLE_LINK_TAGS.has(node.tagName)) {
      sanitizeNavigableLink(node, baseUrl);
    } else if (node.tagName === 'FORM') {
      node.removeAttribute('target');
    } else if (node.tagName === 'IMG') {
      sanitizeImageAttribute(node, 'src', baseUrl);
      sanitizeSrcsetAttribute(node, baseUrl);
    } else if (node.tagName === 'SOURCE' && node.parentElement?.tagName === 'PICTURE') {
      sanitizeSrcsetAttribute(node, baseUrl);
    } else if (node.tagName === 'VIDEO') {
      sanitizeImageAttribute(node, 'poster', baseUrl);
    } else if (node.tagName === 'INPUT' && node.getAttribute('type')?.toLowerCase() === 'image') {
      sanitizeImageAttribute(node, 'src', baseUrl);
    }
    if (node.hasAttribute('background')) {
      sanitizeImageAttribute(node, 'background', baseUrl);
    }
  }
  return content;
}

function hasCssRemoteHttpsImage(css, isHttpsBase) {
  return CSS_HTTPS_URL_RE.test(css) || (isHttpsBase && CSS_PROTOCOL_RELATIVE_URL_RE.test(css));
}

function hasRemoteHttpsImages(html, baseHref) {
  if (!html) return false;
  const baseUrl = getDocumentBaseUrl(baseHref);
  const isHttpsBase = baseUrl?.protocol === 'https:';
  const content = sanitizeEmailHtml(html, baseHref);
  for (const img of content.querySelectorAll('img')) {
    if (isRemoteHttpsImageUrl(img.getAttribute('src'), baseUrl) || hasRemoteHttpsSrcset(img.getAttribute('srcset'), baseUrl)) {
      return true;
    }
  }
  for (const source of content.querySelectorAll('picture source[srcset]')) {
    if (hasRemoteHttpsSrcset(source.getAttribute('srcset'), baseUrl)) return true;
  }
  for (const video of content.querySelectorAll('video[poster]')) {
    if (isRemoteHttpsImageUrl(video.getAttribute('poster'), baseUrl)) return true;
  }
  for (const input of content.querySelectorAll('input[src]')) {
    if (input.getAttribute('type')?.toLowerCase() === 'image' && isRemoteHttpsImageUrl(input.getAttribute('src'), baseUrl)) {
      return true;
    }
  }
  for (const node of content.querySelectorAll('[background]')) {
    if (isRemoteHttpsImageUrl(node.getAttribute('background'), baseUrl)) return true;
  }
  for (const node of content.querySelectorAll('[style]')) {
    const inlineCss = (node.getAttribute('style') || '').replace(CSS_COMMENT_RE, '');
    if (hasCssRemoteHttpsImage(inlineCss, isHttpsBase)) return true;
  }
  for (const style of content.querySelectorAll('style')) {
    const css = (style.textContent || '')
      .replace(CSS_COMMENT_RE, '')
      .replace(CSS_AT_IMPORT_RE, '')
      .replace(CSS_AT_FONT_FACE_RE, '');
    if (hasCssRemoteHttpsImage(css, isHttpsBase)) return true;
  }
  return false;
}

const buildContentSecurityPolicy = (allowRemote) =>
  `default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; img-src data: cid:${allowRemote ? ' https:' : ''}; style-src 'unsafe-inline'; font-src data:`;

function SafeHtmlBody({ html }) {
  const iframeRef = useRef(null);
  const [allowedHtml, setAllowedHtml] = useState(null);
  const allowRemote = allowedHtml === html;
  const hasRemoteRefs = useMemo(() => hasRemoteHttpsImages(html), [html]);

  // Check consent against this body before writing the frame. Clear it when
  // the body changes so switching back also requires a fresh opt-in.
  useEffect(() => {
    setAllowedHtml(null);
  }, [html]);

  const writeContent = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const doc = iframe.contentDocument;
    if (!doc) return;

    doc.open();
    doc.write(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${buildContentSecurityPolicy(allowRemote)}"><meta name="referrer" content="no-referrer"><style>
      body { margin: 0; padding: 8px; font-family: -apple-system, sans-serif; font-size: 14px; color: #d1d5db; background: transparent; word-wrap: break-word; overflow-wrap: break-word; }
      a { color: #3b82f6; }
      img { max-width: 100%; height: auto; }
      table { max-width: 100% !important; }
    </style></head><body></body></html>`);
    doc.close();

    const content = sanitizeEmailHtml(html);
    const resize = () => {
      const h = doc.documentElement?.scrollHeight || doc.body?.scrollHeight;
      if (h) iframe.style.height = `${h + 16}px`;
    };
    content.querySelectorAll('img').forEach(img => img.addEventListener('load', resize, { once: true }));
    doc.body.append(content);
    resize();
  }, [html, allowRemote]);

  useEffect(() => {
    writeContent();
  }, [writeContent]);

  return (
    <div>
      <iframe
        // A policy change needs a fresh document because CSPs are cumulative.
        key={allowRemote ? 'remote' : 'inline'}
        ref={iframeRef}
        // Same-origin access lets the parent populate and size the sandbox;
        // escaped popups let target="_blank" external links open in a new tab
        // without enabling scripts or parent navigation.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        className="w-full border-0 min-h-[100px]"
        style={{ background: 'transparent' }}
        title="Email content"
      />
      {hasRemoteRefs && !allowRemote && (
        <div className="mt-2 flex items-center gap-2 text-xs text-port-text-muted">
          <ImageOff size={14} className="shrink-0" />
          <span>Remote images blocked</span>
          <button
            type="button"
            onClick={() => setAllowedHtml(html)}
            className="text-port-accent hover:underline"
          >
            Load remote images
          </button>
        </div>
      )}
    </div>
  );
}

export default function MessageDetail({ message, accounts, onBack }) {
  const [showReply, setShowReply] = useState(false);
  const [replyBody, setReplyBody] = useState('');
  const [replyEmail, setReplyEmail] = useState('');
  const replyEmailId = useId();
  const [generating, setGenerating] = useState(false);
  const [generatedDraftId, setGeneratedDraftId] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedThread, setRefreshedThread] = useState([]);
  const [displayedMessage, setDisplayedMessage] = useState(message);
  const [actioning, setActioning] = useState(null);
  const [savedVoiceMode, setSavedVoiceMode] = useState(false);
  const [voiceOverride, setVoiceOverride] = useState(undefined);
  const useVoice = voiceOverride ?? savedVoiceMode;

  useEffect(() => {
    setVoiceOverride(undefined);
  }, [message.accountId, message.id]);

  // Sync displayedMessage when the message prop changes (e.g., selecting a different message)
  useEffect(() => {
    setDisplayedMessage(message);
  }, [message]);

  // Load voice mode default from settings
  useEffect(() => {
    getSettings({ silent: true })
      .then(s => setSavedVoiceMode(s?.messages?.voiceMode ?? false))
      .catch(err => console.warn(`⚠️ Failed to load voice mode setting: ${err.message}`));
  }, []);

  const messageAccount = accounts.find(a => a.id === displayedMessage.accountId);
  const account = messageAccount || accounts[0];
  const actions = supportedMessageActions(displayedMessage, messageAccount);
  const senderEmail = displayedMessage.from?.email;
  const teamsSenderEmail = account?.type === 'teams' ? normalizeEmail(senderEmail) : null;
  const needsReplyEmail = account?.type === 'teams' && !teamsSenderEmail;
  const recipientEmail = needsReplyEmail ? normalizeEmail(replyEmail) : teamsSenderEmail || senderEmail;

  // Load thread messages if this message is part of a thread. A failed read
  // falls back to the single message but says so, so a missing conversation is
  // not mistaken for a one-message thread.
  const { threadId, accountId } = message;
  const supportsBodyRefresh = accounts.some(a => a.id === accountId && a.supportsBodyRefresh === true);
  const hasThreadRef = !!(threadId && accountId);
  const fetchThread = useCallback(
    () => getMessageThread(accountId, threadId, { silent: true }).then(data => data?.messages || []),
    [accountId, threadId],
  );
  const {
    items: threadMessages, state: threadState, error: threadError, retry: retryThread, setItems: setThreadMessages,
  } = useListResource(fetchThread, { enabled: hasThreadRef });
  const visibleThread = threadState === 'ready' ? threadMessages : refreshedThread;
  const threadLoading = hasThreadRef && threadState === 'loading' && visibleThread.length === 0;
  const threadStateRef = useRef(threadState);
  useEffect(() => { threadStateRef.current = threadState; }, [threadState]);
  const refreshGeneration = useRef(0);
  const messageGeneration = useRef(0);
  const generatingRef = useRef(false);
  const actioningRef = useRef(false);
  useEffect(() => {
    setRefreshing(false);
    setRefreshedThread([]);
    setShowReply(false);
    setReplyBody('');
    setReplyEmail('');
    setGeneratedDraftId(null);
    setGenerating(false);
    setActioning(null);
    generatingRef.current = false;
    actioningRef.current = false;
    return () => {
      refreshGeneration.current += 1;
      messageGeneration.current += 1;
    };
  }, [message.id, accountId, threadId]);

  const handleRefresh = async () => {
    const generation = ++refreshGeneration.current;
    setRefreshing(true);
    const result = await refreshMessage(message.accountId, message.id).catch(() => null);
    if (generation !== refreshGeneration.current) return;
    setRefreshing(false);
    if (!result) return;
    if (result.error) return toast.error(result.error);
    if (Array.isArray(result)) {
      const updated = result.find(m => m.id === message.id) || result[0];
      if (updated) setDisplayedMessage(prev => ({ ...prev, ...updated }));
      if (hasThreadRef && threadStateRef.current !== 'ready') {
        // Supersede an outstanding read (or retry a failed one), so it cannot
        // replace confirmed refreshed content with its older snapshot.
        setRefreshedThread(result);
        retryThread();
      } else if (result.length > 1) {
        setThreadMessages(result);
      }
    }
    toast.success('Message content refreshed');
  };

  const handleGenerateReply = async () => {
    if (!account) return toast.error('No account available');
    if (generatingRef.current) return;
    const generation = messageGeneration.current;
    generatingRef.current = true;
    setGenerating(true);
    const draft = await generateMessageDraft({
      accountId: account.id,
      replyToMessageId: displayedMessage.id,
      threadId: displayedMessage.threadId,
      context: `Replying to: "${displayedMessage.subject}" from ${messageSender(displayedMessage)}`,
      instructions: '',
      ...(voiceOverride === undefined ? {} : { useVoice: voiceOverride })
    }).catch(() => null);
    if (generation !== messageGeneration.current) return;
    generatingRef.current = false;
    setGenerating(false);
    if (draft) {
      setReplyBody(draft.body);
      setGeneratedDraftId(draft.id);
      setShowReply(true);
      toast.success(useVoice ? 'Conversational AI draft generated' : 'AI draft generated');
    }
  };

  const closeReply = () => {
    setShowReply(false);
    setReplyBody('');
    setReplyEmail('');
    setGeneratedDraftId(null);
  };

  const handleCreateDraft = useSingleFlight(async () => {
    if (!account) return toast.error('No account available');
    if (needsReplyEmail && !recipientEmail) return;
    const fields = {
      body: replyBody,
      ...(!isBridgeAccountType(account.type) && {
        to: recipientEmail ? [recipientEmail] : [],
        subject: `Re: ${displayedMessage.subject || ''}`,
      }),
    };
    const result = generatedDraftId
      ? await updateMessageDraft(generatedDraftId, fields).catch(() => null)
      : await createMessageDraft({
          accountId: account.id,
          replyToMessageId: displayedMessage.id,
          threadId: displayedMessage.threadId,
          ...fields,
          generatedBy: 'manual'
        }).catch(() => null);
    if (!result) return;
    toast.success('Draft saved');
    closeReply();
  });

  const handleAction = (action) => {
    if (!displayedMessage.accountId || actioningRef.current) return;
    const generation = messageGeneration.current;
    actioningRef.current = true;
    setActioning(action);
    executeMessageAction(displayedMessage.accountId, displayedMessage.id, action)
      .then(() => {
        toast.success(`Message ${action}d`);
        if (generation === messageGeneration.current) onBack();
      })
      .catch(() => toast.error(`Failed to ${action} message`))
      .finally(() => {
        if (generation !== messageGeneration.current) return;
        actioningRef.current = false;
        setActioning(null);
      });
  };

  // Show thread or single message
  const hasThread = visibleThread.length > 1;
  const displayMessages = hasThread ? visibleThread : [displayedMessage];
  const aiPrivate = isGmailMessage(displayedMessage, messageAccount) || undefined;

  return (
    <div className="space-y-4">
      {/* Header: back + subject + actions — single compact row */}
      <div className="flex items-center gap-3 px-3 py-2 bg-port-card rounded-lg border border-port-border">
        <button onClick={onBack} aria-label="Back" className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text transition-colors shrink-0">
          <ArrowLeft size={16} />
        </button>
        <div data-ai-private={aiPrivate} className="flex-1 min-w-0">
          <h2 className="text-sm font-medium text-port-text truncate">{displayedMessage.subject || '(no subject)'}</h2>
          {hasThread && (
            <span className="text-xs text-port-text-muted">{formatCount(visibleThread.length)} {visibleThread.length === 1 ? 'message' : 'messages'}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <button onClick={() => setShowReply(!showReply)} aria-label="Reply" className="p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-port-accent hover:bg-port-accent/10 rounded transition-colors" title="Reply"><Reply size={14} /></button>
          <button onClick={() => setVoiceOverride(!useVoice)} aria-label={useVoice ? 'Conversational tone ON — private identity documents stay separate' : 'Conversational tone OFF — replies use professional tone'} className={`p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded transition-colors ${useVoice ? 'text-port-accent-2 bg-port-accent-2/10' : 'text-port-text-muted hover:text-port-text'}`} title={useVoice ? 'Conversational tone ON — private identity documents stay separate' : 'Conversational tone OFF — replies use professional tone'}><User size={14} /></button>
          {account?.canSend !== false && <button onClick={handleGenerateReply} disabled={generating} aria-label="AI Reply" className="p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-port-accent-2 hover:bg-port-accent-2/10 rounded transition-colors disabled:opacity-50" title="AI Reply"><Sparkles size={14} className={generating ? 'animate-pulse' : ''} /></button>}
          {supportsBodyRefresh && (
            <button onClick={handleRefresh} disabled={refreshing} aria-label="Refresh" className="p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-port-accent hover:bg-port-accent/10 rounded transition-colors disabled:opacity-50" title="Refresh"><RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} /></button>
          )}
          <span className="w-px h-4 bg-port-border mx-0.5" />
          {displayedMessage.accountId && actions.includes('archive') && <button onClick={() => handleAction('archive')} disabled={!!actioning} aria-label="Archive" className="p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-port-warning hover:bg-port-warning/10 rounded transition-colors disabled:opacity-50" title="Archive"><Archive size={14} /></button>}
          {displayedMessage.accountId && actions.includes('delete') && <button onClick={() => handleAction('delete')} disabled={!!actioning} aria-label="Delete" className="p-1.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center text-port-error hover:bg-port-error/10 rounded transition-colors disabled:opacity-50" title="Delete"><Trash2 size={14} /></button>}
        </div>
      </div>

      {/* Reply composer */}
      {showReply && (
        <div className="p-4 bg-port-card rounded-lg border border-port-border space-y-3">
          {needsReplyEmail && (
            <div>
              <label htmlFor={replyEmailId} className="block text-xs text-port-text-muted mb-1">Recipient email</label>
              <input
                id={replyEmailId}
                type="email"
                required
                value={replyEmail}
                onChange={e => setReplyEmail(e.target.value)}
                aria-describedby={`${replyEmailId}-help`}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text focus:outline-hidden focus:border-port-accent"
              />
              <p id={`${replyEmailId}-help`} className="mt-1 text-xs text-port-text-muted">Enter a valid email address for the Teams recipient.</p>
            </div>
          )}
          <textarea
            data-ai-private={aiPrivate}
            value={replyBody}
            onChange={(e) => setReplyBody(e.target.value)}
            placeholder="Write your reply..."
            aria-label="Reply message body"
            rows={6}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text placeholder-port-text-subtle focus:outline-hidden focus:border-port-accent resize-y"
          />
          <div className="flex gap-2">
            <button
              onClick={handleCreateDraft}
              disabled={needsReplyEmail && !recipientEmail}
              className="port-btn port-btn-primary flex gap-2"
            >
              <Send size={16} /> Save Draft
            </button>
            <button
              onClick={closeReply}
              className="px-4 py-2 bg-port-border text-port-text/85 rounded-lg text-sm hover:bg-port-border/80 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Message body / thread */}
      {hasThreadRef && threadState === 'error' && (
        <ListLoadError what="the conversation" error={threadError} onRetry={retryThread} />
      )}
      {threadLoading ? (
        <div className="text-sm text-port-text-muted animate-pulse">Loading conversation...</div>
      ) : (
        <div data-ai-private={aiPrivate} className="space-y-3">
          {displayMessages.map((msg, i) => (
            <div
              key={msg.id || i}
              className="p-4 bg-port-card rounded-lg border border-port-border space-y-2"
            >
              <div className="flex items-center gap-4 text-sm">
                <span className="text-port-text-muted">
                  From: <span className="text-port-text">{messageSender(msg)}</span>
                </span>
                {msg.date && (
                  <span className="text-port-text-muted">{formatDateTime(msg.date)}</span>
                )}
              </div>
              {msg.to?.length > 0 && (
                <div className="text-xs text-port-text-muted">
                  To: {msg.to.map(t => typeof t === 'string' ? t : t.email || t).join(', ')}
                </div>
              )}
              <div className="pt-2 border-t border-port-border text-sm text-port-text/85">
                {msg.bodyHtml ? (
                  <SafeHtmlBody html={msg.bodyHtml} />
                ) : (
                  <div className="whitespace-pre-wrap">{msg.bodyText || '(no content)'}</div>
                )}
              </div>
              {supportsBodyRefresh && !msg.bodyFull && msg.bodyText && (
                <div className="text-xs text-port-text-subtle italic">Preview only — re-sync for full content</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
