import { emitToOperatorsOn } from './socketIo.js';
import { messageLogError } from '../lib/messageLogError.js';
import { ServerError } from '../lib/errorHandler.js';
import { sendViaForAccountType } from '../lib/messageTransport.js';
import { planDelivery } from '../lib/messageBrowserCompose.js';
import { getDraft, claimDraftForSend, finishDraftSend, releaseDraftSend, scheduleDraftSend } from './messageDrafts.js';
import { getAccount, listAccounts } from './messageAccounts.js';

// Everything a browser delivery needs that can be refused WITHOUT consuming the
// draft's approval: whether it can be delivered at all and to whom, the message it
// answers (looked up in the draft's OWN account cache, so a draft can never answer
// another account's thread), and whether the shared browser sign-in could be a
// different account of the same type.
async function prepareBrowserDelivery(account, draft) {
  let replyTarget = null;
  if (draft.replyToMessageId) {
    const { getMessage } = await import('./messageSync.js');
    replyTarget = await getMessage(account.id, draft.replyToMessageId);
  }
  const planned = planDelivery(account.type, draft, replyTarget);
  if (!planned.ok) return { refusal: { success: false, status: planned.status, code: planned.code, error: planned.error } };
  const sameType = (await listAccounts()).filter(other => other.type === account.type && other.enabled !== false);
  return { delivery: { replyTarget, requireIdentity: sameType.length > 1 } };
}

// accountId and sendVia are immutable after creation (updateDraft's allowlist).
// Validate those before claiming so configuration errors leave approval intact.
async function resolveSender(draft) {
  const refuse = (status, code, error) => ({ refusal: { success: false, status, code, error } });
  const account = await getAccount(draft.accountId);
  if (!account) return refuse(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
  if (account.canSend === false) {
    return refuse(501, 'SEND_NOT_SUPPORTED', "Sending from this account isn't supported yet — copy the draft");
  }
  const expectedSendVia = sendViaForAccountType(account.type);
  if (draft.sendVia !== expectedSendVia) {
    return refuse(400, 'SEND_VIA_MISMATCH', `sendVia "${draft.sendVia}" does not match account type "${account.type}" (expected "${expectedSendVia}")`);
  }
  return { account };
}

/** Choose when an approved draft leaves, for an account that can send it. */
export async function scheduleDraft(draftId, sendAt) {
  const draft = await getDraft(draftId);
  if (!draft) throw new ServerError('Draft not found', { status: 404, code: 'DRAFT_NOT_FOUND' });
  const { refusal } = await resolveSender(draft);
  if (refusal) throw new ServerError(refusal.error, { status: refusal.status, code: refusal.code });
  return scheduleDraftSend(draftId, sendAt);
}

/** `scheduledFor` is the send time whose timer asks. Without it, the user asked just now. */
export async function sendDraft(draftId, io, { scheduledFor } = {}) {
  let draft = await getDraft(draftId);
  if (!draft) return { success: false, status: 404, code: 'DRAFT_NOT_FOUND', error: 'Draft not found' };
  if (draft.status !== 'approved') return { success: false, status: 409, code: 'DRAFT_STATE_CONFLICT', error: `Draft status is "${draft.status}", must be "approved"` };

  const { account, refusal: senderRefusal } = await resolveSender(draft);
  if (senderRefusal) return senderRefusal;

  let delivery = null;
  let validateClaim;
  let chatApp;
  let sendGmail;
  if (draft.sendVia === 'playwright') {
    const prepared = await prepareBrowserDelivery(account, draft);
    if (prepared.refusal) return prepared.refusal;
    delivery = prepared.delivery;
    if (account.type === 'outlook' && draft.replyToMessageId) {
      // A draft can be edited and re-approved while its reply target is loading.
      validateClaim = claimed => {
        const planned = planDelivery(account.type, claimed, delivery.replyTarget);
        if (!planned.ok) throw new ServerError(planned.error, { status: planned.status, code: planned.code });
      };
    }
  } else if (draft.sendVia === 'bridge') {
    const { bridgeChatApp, resolveBridgeDraftTarget, prepareBridgeDelivery } = await import('./messageBridges/bridgeManager.js');
    const target = await resolveBridgeDraftTarget(account, draft);
    if (!target) {
      return { success: false, status: 409, code: 'BRIDGE_DESTINATION_UNRESOLVED', error: 'The destination chat is unavailable. Sync the account and review the draft again.' };
    }
    const assertDestinationApproved = claimed => {
      if (claimed.approvedChatId !== target.destination.chatId) {
        throw new ServerError('Review and approve the current destination chat before sending.', {
          status: 409, code: 'BRIDGE_DESTINATION_NOT_APPROVED'
        });
      }
    };
    assertDestinationApproved(draft);
    const prepared = await prepareBridgeDelivery(account, draft, target);
    if (prepared.refusal) return prepared.refusal;
    delivery = prepared.delivery;
    chatApp = bridgeChatApp(account.type);
    validateClaim = claimed => {
      assertDestinationApproved(claimed);
      prepared.validateClaim?.(claimed);
      // iMessage delivery preparation validates the exact body passed to Messages.app.
      if (account.type === 'imessage' && claimed.body !== draft.body) {
        throw new ServerError('The approved iMessage reply changed. Send the current draft again.', { status: 409, code: 'DRAFT_STATE_CONFLICT' });
      }
    };
  } else if (draft.sendVia === 'api') {
    const gmail = await import('./messageGmailSync.js');
    sendGmail = gmail.sendGmail;
    const { refusal } = gmail.validateGmailDraftHeaders(draft);
    if (refusal) return refusal;
    if (draft.replyToMessageId) {
      const { getMessage } = await import('./messageSync.js');
      const original = await getMessage(account.id, draft.replyToMessageId);
      const prepared = await gmail.prepareGmailReply(account, draft, original);
      if (prepared.refusal) return prepared.refusal;
      delivery = prepared.delivery;
    }
    validateClaim = claimed => {
      const { refusal } = gmail.validateGmailDraftHeaders(claimed, delivery);
      if (refusal) throw new ServerError(refusal.error, { status: refusal.status, code: refusal.code });
      if (claimed.replyToMessageId) gmail.assertGmailReplyDraft(account, claimed, delivery);
    };
  }

  draft = await claimDraftForSend(draftId, validateClaim, draft, scheduledFor);
  console.log(`📧 Sending draft ${draft.id} via ${draft.sendVia}`);

  const dispatch = async () => {
    if (draft.sendVia === 'bridge') {
      const { sendBridgeDraft } = await import('./messageBridges/bridgeManager.js');
      return sendBridgeDraft(account, draft, delivery);
    }
    if (draft.sendVia === 'api') {
      return delivery ? sendGmail(account, draft, delivery) : sendGmail(account, draft);
    }
    const { sendPlaywright } = await import('./messagePlaywrightSync.js');
    return sendPlaywright(account, draft, delivery);
  };

  const complete = async () => {
    // An adapter reports a definite "not sent" by returning it. A throw after
    // dispatch began proves nothing about whether the message left, so it is
    // parked as unknown rather than downgraded to a re-approvable failure.
    const result = await dispatch().catch(async (error) => {
      console.warn(`⚠️ Draft send threw for ${draft.id}: ${messageLogError(error)}`);
      return {
        success: false,
        deliveryUnknown: true,
        status: 502,
        error: `The send failed after it started, so PortOS cannot tell whether the message left. ${chatApp ? `Open the chat in ${chatApp}` : 'Check the Sent folder'}, then record the outcome. PortOS will not resend it.`
      };
    });

    if (result?.success) {
      await finishDraftSend(draftId, draft.sendAttemptId, true);
      emitToOperatorsOn(io, 'messages:draft:sent', { draftId });
      emitToOperatorsOn(io, 'messages:changed', {});
      console.log(`📧 Draft sent successfully: ${draft.id}`);
    } else if (result?.deliveryUnknown) {
      // The transport cannot say whether it left. Park the draft in the same
      // human-reconciled state a crash leaves — never `failed`, which can be re-approved and resent.
      await finishDraftSend(draftId, draft.sendAttemptId, 'delivery_unknown').catch(err => console.warn(`⚠️ Failed to mark draft delivery unknown: ${messageLogError(err)}`));
      emitToOperatorsOn(io, 'messages:changed', {});
      console.warn(`⚠️ Draft delivery unconfirmed: ${draft.id} awaits reconciliation`);
      return { success: false, status: result.status ?? 502, code: 'DELIVERY_UNKNOWN', error: result.error };
    } else {
      await finishDraftSend(draftId, draft.sendAttemptId, false).catch(err => console.warn(`⚠️ Failed to mark draft as failed: ${messageLogError(err)}`));
      const errorMsg = result?.error ?? 'Unknown error sending draft';
      console.error(`📧 Draft send failed: ${messageLogError(result)}`);
      return { success: false, status: result?.status ?? 500, code: result?.code ?? 'SEND_FAILED', error: errorMsg, livePath: result?.livePath };
    }

    return result;
  };
  return complete().finally(() => releaseDraftSend(draftId, draft.sendAttemptId));
}
