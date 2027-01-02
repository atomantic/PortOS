import { emitToOperatorsOn } from '../services/socketIo.js';
import { messageInboxRead, messageDetailRead } from './messageInboxRead.js';
import express from '../lib/http/index.js';
import {
  createAccountSchema,
  updateAccountSchema,
  createDraftSchema,
  updateDraftSchema,
  bridgeDraftAddressingSchema,
  approveDraftSchema,
  scheduleDraftSchema,
  reconcileDraftSchema,
  generateDraftSchema,
  evaluateMessagesSchema,
  updateSelectorsSchema,
  draftListQuerySchema,
  testTokenQuerySchema,
  messageParamsSchema,
  MESSAGE_TOKEN_PROVIDERS,
  messageSyncBodySchema,
  messageFetchFullBodySchema,
  messageActionBodySchema,
  messageTokenProviderBodySchema,
  messageBridgePairBodySchema,
  newsletterScanSchema,
  newsletterListSchema,
  newsletterUnsubscribeSchema,
  newsletterClearSchema,
  newsletterDismissSchema,
} from '../lib/messagesValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { ABUSE_GUARD_PAGE_BREADCRUMB } from '../lib/navManifest.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { parseBrowserOrigin, requestOriginFrom } from '../lib/oauthOrigin.js';
import { UUID_RE } from '../lib/fileUtils.js';
import { isBridgeAccountType, MESSAGE_ACCOUNT_TRANSPORT, sendViaForAccountType } from '../lib/messageTransport.js';
import { requireNonGoogleWorkspaceSource } from '../lib/googleWorkspaceAccess.js';
import { normalizeEmail } from '../lib/messageRecipientEmail.js';
import * as messageAccounts from '../services/messageAccounts.js';
import * as messageSync from '../services/messageSync.js';
import * as messageDrafts from '../services/messageDrafts.js';
import * as messageSender from '../services/messageSender.js';
import * as messageBridges from '../services/messageBridges/bridgeManager.js';
import {
  clearNewsletterMail, dismissNewsletterRecord, listNewsletterMessages, listNewsletters, requestUnsubscribe, scanNewsletters,
} from '../services/messageNewsletters.js';
import { deleteUnsubscribeRecords } from '../services/messageUnsubscribeRecords.js';
import { getSelectors, updateSelectors, testSelectors, launchProvider } from '../services/messagePlaywrightSync.js';
import { evaluateMessages, generateReplyBody } from '../services/messageEvaluator.js';
import { executeAction } from '../services/messageActions.js';
import { getToken, getTokenStatus, testApi, clearTokenCache } from '../services/messageTokenExtractor.js';

const router = express.Router();

// Maximum number of messages fetched for a full-body refresh pass.
// When the result set hits this cap the response includes truncated:true so
// callers know there may be un-refreshed messages beyond the limit.
const FULL_BODY_REFRESH_LIMIT = 1000;

// === Account Routes ===
router.get('/accounts', asyncHandler(async (req, res) => {
  const accounts = await messageAccounts.listAccounts();
  res.json(accounts.map(messageBridges.withBridgeStatus));
}));

router.post('/accounts', asyncHandler(async (req, res) => {
  const data = validateRequest(createAccountSchema, req.body);
  const account = await messageAccounts.createAccount(data);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.status(201).json(messageBridges.withBridgeStatus(account));
}));

router.put('/accounts/:id', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  const updates = validateRequest(updateAccountSchema, req.body);
  if (updates.syncConfig?.slackChannelIds) {
    const existing = await messageAccounts.getAccount(req.params.id);
    if (existing && existing.type !== 'slack') throw new ServerError('Slack channels require a Slack workspace account.', { status: 400 });
    updates.syncConfig.slackChannelIds = [...new Set(updates.syncConfig.slackChannelIds)];
  }
  const account = await messageAccounts.updateAccount(req.params.id, updates);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (updates.enabled !== undefined) await messageBridges.reconcileBridgeAccount(account);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(messageBridges.withBridgeStatus(account));
}));

// === Bridge pairing (#22244) ===
// Pairing secrets go straight to the provider. A short-lived link is returned only to the requesting panel.
const bridgeAccountId = (req) => {
  if (!UUID_RE.test(req.params.id)) throw new ServerError('Invalid account ID format', { status: 400 });
  return req.params.id;
};

const bridgeAccountResponse = async (id) => {
  const account = await messageAccounts.getAccount(id);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  return messageBridges.withBridgeStatus(account);
};

router.post('/accounts/:id/bridge/pair', asyncHandler(async (req, res) => {
  const id = bridgeAccountId(req);
  const body = validateRequest(messageBridgePairBodySchema, req.body ?? {});
  if (body.step === 'slack-start' || body.step === 'slack-callback') {
    const origin = parseBrowserOrigin(body.origin);
    if (origin?.protocol !== 'https:' || origin.origin !== (req.headers.origin || requestOriginFrom(req))) {
      throw new ServerError('Open PortOS over private HTTPS to connect Slack.', { status: 400, code: 'SLACK_HTTPS_REQUIRED' });
    }
    body.redirectUri = new URL('/messages/config', origin).href;
  }
  const result = await messageBridges.pairBridgeAccount(id, body);
  res.set('Cache-Control', 'no-store');
  if (result.step === 'done') emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json({ ...result, account: await bridgeAccountResponse(id) });
}));

router.get('/accounts/:id/bridge/slack/channels', asyncHandler(async (req, res) => {
  const id = bridgeAccountId(req);
  validateRequest(emptyQuerySchema, req.query);
  res.json({ channels: await messageBridges.listSlackBridgeChannels(id) });
}));

router.post('/accounts/:id/bridge/cancel', asyncHandler(async (req, res) => {
  const id = bridgeAccountId(req);
  await messageBridges.cancelBridgePairing(id);
  res.json(await bridgeAccountResponse(id));
}));

router.post('/accounts/:id/bridge/connect', asyncHandler(async (req, res) => {
  const id = bridgeAccountId(req);
  await messageBridges.connectBridgeAccount(id);
  res.json(await bridgeAccountResponse(id));
}));

router.post('/accounts/:id/bridge/unpair', asyncHandler(async (req, res) => {
  const id = bridgeAccountId(req);
  await messageBridges.unpairBridgeAccount(id);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await bridgeAccountResponse(id));
}));

router.delete('/accounts/:id', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  // Stop scheduled ingestion, retaining the account for retry if cleanup fails.
  // Missing accounts still need cleanup: older deletions may have left orphans.
  await messageAccounts.updateAccount(req.params.id, { enabled: false });
  // A bridge login is signed out and its encrypted session deleted before the account record goes.
  await messageBridges.removeBridgeAccount(req.params.id);
  await messageSync.deleteCache(req.params.id);
  await messageDrafts.deleteDraftsByAccountId(req.params.id);
  await deleteUnsubscribeRecords(req.params.id);
  // Derived copies (subjects, previews, participants) live in the Timeline, Tribe (#12984),
  // and machine-local decision corpora (#23353).
  // Lazy: these reach settings/DB modules that most route suites (and boot) never need.
  const [humanActivity, { deleteAutoTouchpoints }, { purgeMessageDecisionCorpora }, { purgeTriageRules }] = await Promise.all([
    import('../services/humanActivity.js'),
    import('../services/tribe.js'),
    import('../services/decisionExamples.js'),
    import('../services/messageTriageRules.js'),
  ]);
  const { days } = await humanActivity.deleteEvents({ accountId: req.params.id });
  // First, because a retry of this delete no longer knows the days; the later steps can be repeated.
  if (days?.length) {
    const { refreshDigestsAfterErase } = await import('../services/activityDigest.js');
    await refreshDigestsAfterErase(days);
  }
  await messageDrafts.deleteErasedOutreachDrafts();
  await deleteAutoTouchpoints({ accountId: req.params.id });
  const remainingAccounts = ((await messageAccounts.listAccounts()) ?? [])
    .filter((account) => account.id !== req.params.id);
  await purgeMessageDecisionCorpora(req.params.id, { remainingAccountCount: remainingAccounts.length });
  await purgeTriageRules(req.params.id, { remainingTypes: remainingAccounts.map((account) => account.type) });
  await messageAccounts.deleteAccount(req.params.id);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.status(204).send();
}));

// === Sync Routes ===
router.post('/sync/:accountId', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.accountId)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  // An omitted mode stays undefined so syncAccount selects the account's supported
  // default; an explicit one is validated against the account there.
  const { mode } = validateRequest(messageSyncBodySchema, req.body ?? {});
  const io = req.app.get('io');
  const result = await messageSync.syncAccount(req.params.accountId, io, { mode });
  if (result.error) throw new ServerError(result.error, { status: result.status || 404 });
  res.json(result);
}));

// === Inbox Routes ===
router.get('/inbox', messageInboxRead);

// === Newsletter Routes ===
// Reading, previewing, and scanning never contact a sender or move mail; only unsubscribe and clear do.
router.get('/newsletters', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await listNewsletters());
}));

router.get('/newsletters/messages', asyncHandler(async (req, res) => {
  const data = validateRequest(newsletterListSchema, req.query);
  res.json(await listNewsletterMessages(data));
}));

router.post('/newsletters/scan', asyncHandler(async (req, res) => {
  const { accountId } = validateRequest(newsletterScanSchema, req.body);
  const result = await scanNewsletters(accountId);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(result);
}));

// Acts in public as the user, so PUBLIC_ACTION_ROUTES refuses it to agent sessions.
router.post('/newsletters/unsubscribe', asyncHandler(async (req, res) => {
  const data = validateRequest(newsletterUnsubscribeSchema, req.body);
  res.json(await requestUnsubscribe(data, req.app.get('io')));
}));

router.post('/newsletters/clear', asyncHandler(async (req, res) => {
  const data = validateRequest(newsletterClearSchema, req.body);
  const result = await clearNewsletterMail(data);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(result);
}));

router.post('/newsletters/dismiss', asyncHandler(async (req, res) => {
  const data = validateRequest(newsletterDismissSchema, req.body);
  const result = await dismissNewsletterRecord(data);
  if (result.dismissed > 0) emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(result);
}));

// === Evaluate Route ===
router.post('/evaluate', asyncHandler(async (req, res) => {
  const { accountId, messageIds } = validateRequest(evaluateMessagesSchema, req.body ?? {});
  if (accountId) requireNonGoogleWorkspaceSource((await messageAccounts.getAccount(accountId))?.type);
  const { messages, googleAccountsExcluded, chatAccountTypesExcluded } = await messageSync.getMessages({
    forModel: true,
    accountId,
    messageIds,
    unevaluatedOnly: !messageIds,
    limit: messageIds ? 100 : 20
  });
  // Explicit requests report IDs absent from the selected account(s), including
  // when none exist. Existing requested messages can still be evaluated.
  const foundIds = new Set(messages.map(message => message.id));
  const missingMessageIds = messageIds ? [...new Set(messageIds)].filter(id => !foundIds.has(id)) : [];
  const exclusions = googleAccountsExcluded ? { googleAccountsExcluded: true } : {};
  if (chatAccountTypesExcluded?.length) exclusions.chatAccountTypesExcluded = chatAccountTypesExcluded;
  if (!messages.length) return res.json({ evaluations: {}, missingMessageIds, ...exclusions });

  const result = await evaluateMessages(messages);

  // Store evaluations back on cached messages
  await messageSync.updateMessageEvaluations(result.evaluations, messages);

  res.json({ ...result, missingMessageIds, ...exclusions });
}));

// === Draft Routes ===

const isBridgeDraft = (draft, account) => isBridgeAccountType(account?.type) || draft.sendVia === 'bridge';

async function presentDraft(draft, account) {
  if (!isBridgeDraft(draft, account)) return draft;
  const target = account && await messageBridges.resolveBridgeDraftTarget(account, draft);
  const destination = target?.destination ?? { unresolved: true };
  return {
    ...draft,
    destination,
    ...(draft.status === 'approved' && (destination.unresolved || draft.approvedChatId !== destination.chatId)
      && { needsDestinationApproval: true })
  };
}

async function presentUpdatedDraft(draft) {
  const account = draft.accountId ? await messageAccounts.getAccount(draft.accountId) : null;
  return presentDraft(draft, account);
}

function validateBridgeAddressing(data) {
  if (!bridgeDraftAddressingSchema.safeParse(data).success) {
    throw new ServerError('Bridge drafts use the chat destination. Omit To, Cc and Subject.', {
      status: 400, code: 'BRIDGE_DRAFT_ADDRESSING_FORBIDDEN'
    });
  }
}

router.get('/drafts', asyncHandler(async (req, res) => {
  const { accountId, status } = validateRequest(draftListQuerySchema, req.query);
  if (accountId && !UUID_RE.test(accountId)) {
    throw new ServerError('Invalid accountId format', { status: 400 });
  }
  const drafts = await messageDrafts.listDrafts({ accountId, status });
  if (drafts.length === 0) return res.json(drafts);
  const accounts = new Map((await messageAccounts.listAccounts()).map(account => [account.id, account]));
  res.json(await Promise.all(drafts.map(draft => presentDraft(draft, accounts.get(draft.accountId)))));
}));

router.post('/drafts', asyncHandler(async (req, res) => {
  const data = validateRequest(createDraftSchema, req.body);
  const account = await messageAccounts.getAccount(data.accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (isBridgeAccountType(account.type)) validateBridgeAddressing(req.body);
  const derivedSendVia = sendViaForAccountType(account.type) ?? 'playwright';
  if (data.sendVia && data.sendVia !== derivedSendVia) {
    throw new ServerError(`sendVia "${data.sendVia}" conflicts with account type "${account.type}" (expected "${derivedSendVia}")`, { status: 400 });
  }
  data.sendVia = derivedSendVia;
  const draft = await messageDrafts.createDraft(data);
  emitToOperatorsOn(req.app.get('io'), 'messages:draft:created', { draftId: draft.id });
  res.status(201).json(await presentDraft(draft, account));
}));

const replySubject = (subject) => {
  const trimmed = String(subject ?? '').trim();
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`.trim();
};

router.post('/drafts/generate', asyncHandler(async (req, res) => {
  const data = validateRequest(generateDraftSchema, req.body);
  const account = await messageAccounts.getAccount(data.accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });

  requireNonGoogleWorkspaceSource(account.type);
  if (account.canSend === false) {
    throw new ServerError("Sending from this account isn't supported yet, so no reply draft was generated", { status: 501, code: 'SEND_NOT_SUPPORTED' });
  }
  // Fetch the required original message to build the AI reply.
  let to = [];
  let subject = '';
  const originalMsg = await messageSync.getMessage(data.accountId, data.replyToMessageId);
  if (!originalMsg) throw new ServerError('The message being replied to was not found', { status: 404, code: 'REPLY_ORIGINAL_NOT_FOUND' });
  // Teams can draft without an address, which the user supplies before sending.
  const sender = originalMsg.from?.email;
  if (MESSAGE_ACCOUNT_TRANSPORT[account.type]?.email) {
    if (!sender) throw new ServerError('The original message has no sender address to reply to', { status: 422, code: 'REPLY_TARGET_UNAVAILABLE' });
    to = [sender];
    subject = replySubject(originalMsg.subject);
  } else if (account.type === 'teams') {
    const recipient = normalizeEmail(sender);
    if (recipient) to = [recipient];
  }
  // Load thread context if available
  let threadMessages = null;
  if (data.threadId) {
    threadMessages = await messageSync.getThread(data.accountId, data.threadId).catch(() => null);
  }
  const aiResult = await generateReplyBody(originalMsg, data.instructions, {
    source: MESSAGE_ACCOUNT_TRANSPORT[account.type]?.abuseGuardSource ?? null,
    useVoice: data.useVoice,
    threadMessages
  });
  if (!aiResult?.body?.trim()) throw new ServerError(`The selected model did not produce a reply draft. Check ${ABUSE_GUARD_PAGE_BREADCRUMB}.`, { status: 422, code: 'UNTRUSTED_REPLY_UNAVAILABLE' });

  const draft = await messageDrafts.createDraft({
    accountId: data.accountId,
    replyToMessageId: data.replyToMessageId,
    threadId: data.threadId,
    to,
    subject,
    body: aiResult.body,
    generatedBy: 'ai',
    sendVia: sendViaForAccountType(account.type) ?? 'playwright'
  });
  emitToOperatorsOn(req.app.get('io'), 'messages:draft:created', { draftId: draft.id });
  res.status(201).json(await presentDraft(draft, account));
}));

router.put('/drafts/:id', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const updates = validateRequest(updateDraftSchema, req.body);
  const draft = await messageDrafts.updateDraft(req.params.id, updates, async current => {
    const account = current.accountId ? await messageAccounts.getAccount(current.accountId) : null;
    if (!isBridgeDraft(current, account)) return;
    validateBridgeAddressing(updates);
    if (updates.status === 'approved') {
      throw new ServerError('Open the draft and approve its destination chat.', {
        status: 409, code: 'BRIDGE_DESTINATION_NOT_APPROVED'
      });
    }
  });
  if (!draft) throw new ServerError('Draft not found', { status: 404 });
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await presentUpdatedDraft(draft));
}));

router.post('/drafts/:id/approve', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const { chatId } = validateRequest(approveDraftSchema, req.body ?? {});
  const draft = await messageDrafts.approveDraft(req.params.id, async current => {
    const account = current.accountId ? await messageAccounts.getAccount(current.accountId) : null;
    if (!isBridgeDraft(current, account)) return null;
    const target = account && await messageBridges.resolveBridgeDraftTarget(account, current);
    if (!target) {
      throw new ServerError('The destination chat is unavailable. Sync the account and review the draft again.', {
        status: 409, code: 'BRIDGE_DESTINATION_UNRESOLVED'
      });
    }
    if (chatId !== target.destination.chatId) {
      throw new ServerError('Review and approve the current destination chat.', {
        status: 409, code: 'BRIDGE_DESTINATION_NOT_APPROVED'
      });
    }
    return target.destination.chatId;
  });
  if (!draft) throw new ServerError('Draft not found', { status: 404 });
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await presentUpdatedDraft(draft));
}));

router.post('/drafts/:id/reconcile', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const data = validateRequest(reconcileDraftSchema, req.body);
  const draft = await messageDrafts.reconcileDraftSend(req.params.id, data);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await presentUpdatedDraft(draft));
}));

router.post('/drafts/:id/send', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const io = req.app.get('io');
  const result = await messageSender.sendDraft(req.params.id, io);
  if (!result.success) {
    throw new ServerError(result.error, { status: result.status || 500, code: result.code, context: { livePath: result.livePath } });
  }
  res.json(result);
}));

router.put('/drafts/:id/schedule', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  // Nobody watches a scheduled send, so the chosen time is the user's consent to it.
  if (req.portosAuthContext?.sessionLabel != null) {
    throw new ServerError('Only the operator can choose when a message is sent.', { status: 403, code: 'USER_APPROVAL_REQUIRED' });
  }
  const { sendAt } = validateRequest(scheduleDraftSchema, req.body);
  const draft = await messageSender.scheduleDraft(req.params.id, sendAt);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await presentUpdatedDraft(draft));
}));

router.delete('/drafts/:id/schedule', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const draft = await messageDrafts.cancelDraftSend(req.params.id);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(await presentUpdatedDraft(draft));
}));

router.delete('/drafts/:id', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid draft ID format', { status: 400 });
  }
  const deleted = await messageDrafts.deleteDraft(req.params.id);
  if (!deleted) throw new ServerError('Draft not found', { status: 404 });
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.status(204).send();
}));

// === Browser Launch Route ===
router.post('/launch/:accountId', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.accountId)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  const account = await messageAccounts.getAccount(req.params.accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (account.type === 'gmail') throw new ServerError('Gmail uses the Google API, not browser automation', { status: 400 });
  const result = await launchProvider(account.type);
  if (!result.success) throw new ServerError(result.error, { status: 503 });
  res.json(result);
}));

// === Gmail API Enable Route ===
router.post('/gmail/enable-api', asyncHandler(async (req, res) => {
  const { getCredentials } = await import('../services/googleAuth.js');
  const credentials = await getCredentials();

  // Try to detect the project ID from the stored client ID
  const clientId = credentials?.clientId || '';
  const projectMatch = clientId.match(/^(\d+)-/);
  const projectId = projectMatch ? projectMatch[1] : '';
  const projectParam = projectId ? `?project=${projectId}` : '';
  const enableUrl = `https://console.cloud.google.com/apis/library/gmail.googleapis.com${projectParam}`;

  // Try to open in browser
  const { navigateToUrl } = await import('../services/browserService.js');
  const opened = await navigateToUrl(enableUrl).catch(() => null);

  res.json({
    success: !!opened,
    url: enableUrl,
    message: opened
      ? 'Opened Gmail API page in browser. Click "Enable" if not already enabled.'
      : 'Could not open browser. Visit the URL manually to enable the Gmail API.'
  });
}));

// === Selector Routes ===
router.get('/selectors', asyncHandler(async (req, res) => {
  const selectors = await getSelectors({ strict: true });
  res.json(selectors);
}));

const ALLOWED_PROVIDERS = ['outlook', 'teams'];

router.put('/selectors/:provider', asyncHandler(async (req, res) => {
  if (!ALLOWED_PROVIDERS.includes(req.params.provider)) {
    throw new ServerError('Invalid provider', { status: 400 });
  }
  const { selectors } = validateRequest(updateSelectorsSchema, req.body);
  const updated = await updateSelectors(req.params.provider, selectors);
  res.json(updated);
}));

router.post('/selectors/:provider/test', asyncHandler(async (req, res) => {
  if (!ALLOWED_PROVIDERS.includes(req.params.provider)) {
    throw new ServerError('Invalid provider', { status: 400 });
  }
  const result = await testSelectors(req.params.provider);
  res.json(result);
}));

// === Thread Route ===
router.get('/thread/:accountId/:threadId', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.accountId)) {
    throw new ServerError('Invalid accountId format', { status: 400 });
  }
  if (!req.params.threadId) throw new ServerError('threadId is required', { status: 400 });
  const messages = await messageSync.getThread(req.params.accountId, req.params.threadId);
  res.json({ messages });
}));

async function requireBodyRefreshAccount(accountId) {
  const account = await messageAccounts.getAccount(accountId);
  if (!account) throw new ServerError('Account not found', { status: 404 });
  if (MESSAGE_ACCOUNT_TRANSPORT[account.type]?.supportsBodyRefresh !== true) {
    throw new ServerError('This account does not support refreshing message content', {
      status: 400, code: 'BODY_REFRESH_NOT_SUPPORTED'
    });
  }
}

// === Per-message refresh ===
router.post('/:accountId/:messageId/refresh', asyncHandler(async (req, res) => {
  const parsed = messageParamsSchema.safeParse(req.params);
  if (!parsed.success) throw new ServerError('Invalid accountId or messageId format', { status: 400 });
  const { accountId, messageId } = parsed.data;
  await requireBodyRefreshAccount(accountId);
  const message = await messageSync.getMessage(accountId, messageId);
  if (!message) throw new ServerError('Message not found', { status: 404 });
  const result = await messageSync.refreshMessage(accountId, messageId);
  if (result?.error) {
    const status = result.error === 'no-browser' || result.error === 'auth-required' ? 503 : 502;
    throw new ServerError(result.message || result.error, { status, context: { livePath: result.livePath } });
  }
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(result);
}));

// === Fetch full content for preview-only messages ===
router.post('/fetch-full/:accountId', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.accountId)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  const { accountId } = req.params;
  await requireBodyRefreshAccount(accountId);

  const { force } = validateRequest(messageFetchFullBodySchema, req.body ?? {});
  const allResult = await messageSync.getMessages({ accountId, limit: FULL_BODY_REFRESH_LIMIT });
  const truncated = allResult.messages.length >= FULL_BODY_REFRESH_LIMIT;
  const toRefresh = force ? allResult.messages : allResult.messages.filter(m => m.bodyFull === false);
  const { updated } = await messageSync.refreshMessages(accountId, toRefresh.map(msg => msg.id));

  if (updated > 0) emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json({ updated, total: toRefresh.length, truncated });
}));

// === Clear account cache ===
router.post('/accounts/:id/cache/clear', asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    throw new ServerError('Invalid account ID format', { status: 400 });
  }
  await messageSync.deleteCache(req.params.id);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.status(204).send();
}));

// === Message Action Route (archive/delete) ===
router.post('/:accountId/:messageId/action', asyncHandler(async (req, res) => {
  const parsed = messageParamsSchema.safeParse(req.params);
  if (!parsed.success) throw new ServerError('Invalid accountId or messageId format', { status: 400 });
  const { accountId, messageId } = parsed.data;
  const { action } = validateRequest(messageActionBodySchema, req.body);
  const result = await executeAction(accountId, messageId, action);
  emitToOperatorsOn(req.app.get('io'), 'messages:changed', {});
  res.json(result);
}));

// === Debug: Token Extraction & API Testing ===
const ALLOWED_TOKEN_PROVIDERS = MESSAGE_TOKEN_PROVIDERS;

router.get('/debug/token-status', asyncHandler(async (req, res) => {
  const statuses = ALLOWED_TOKEN_PROVIDERS.map(p => getTokenStatus(p));
  res.json({ providers: statuses });
}));

router.post('/debug/test-token', asyncHandler(async (req, res) => {
  const { provider = 'outlook' } = validateRequest(messageTokenProviderBodySchema, req.body ?? {});
  const { top } = validateRequest(testTokenQuerySchema, req.query);
  const tokenResult = await getToken(provider);
  if (tokenResult.error) {
    throw new ServerError(tokenResult.message || tokenResult.error, {
      status: 503,
      context: { reason: tokenResult.error, provider: tokenResult.provider }
    });
  }

  const decoded = tokenResult.decoded || {};
  const tokenInfo = {
    provider,
    fresh: tokenResult.fresh,
    length: tokenResult.token.length,
    expires: decoded.exp ? new Date(decoded.exp * 1000).toISOString() : 'unknown',
    audience: decoded.aud || 'unknown',
    scopes: decoded.scp || decoded.roles || 'unknown'
  };

  const apiResult = await testApi(provider, tokenResult.token, parseInt(top, 10) || 5);

  // Trim the raw Graph/Outlook response to a status summary — message bodies and
  // recipient lists have no business in a token-connectivity check response.
  res.json({
    token: tokenInfo,
    api: {
      success: apiResult.success === true,
      ...(apiResult.status !== undefined && { status: apiResult.status }),
      ...(apiResult.error !== undefined && { error: apiResult.error }),
      ...(apiResult.count !== undefined && { count: apiResult.count }),
      ...(apiResult.note !== undefined && { note: apiResult.note })
    }
  });
}));

router.post('/debug/clear-token', asyncHandler(async (req, res) => {
  const { provider = null } = validateRequest(messageTokenProviderBodySchema, req.body ?? {});
  clearTokenCache(provider);
  res.json({ cleared: true, provider: provider || 'all' });
}));

// === Message Detail Route (last to avoid capturing /launch, /selectors paths) ===

router.get('/:accountId/:messageId', messageDetailRead);

export default router;
