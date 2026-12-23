// One table for what each message-account type can deliver and over which transport.
//
// `MESSAGE_ACCOUNT_TRANSPORT`, `MESSAGE_ACCOUNT_TYPES`, `BRIDGE_ACCOUNT_TYPES` — the one table of what each message-account
// type delivers (`sendVia`, email-capable): `sendViaForAccountType`, `accountTypeCanSend`, and
// `pickEmailSenderAccount` (privacy email lanes prefer an API transport, never pick a Teams chat).
//
// Account capability, draft `sendVia`, the sender's mismatch guard and the privacy email lanes all
// read this, so "Outlook can send" is declared once.
//
// `email` marks accounts that can deliver to an arbitrary email address. A Teams
// chat reaches a person, not a mailbox, so it is sendable but never an email lane.
//
// `syncModes` lists the sync modes the provider can honor, first entry = the mode an
// omitted request selects. `readState` says whether sync can measure read/unread:
// without it an `unread` sync is indistinguishable from a full one, so it is not
// offered (Teams' extraction cannot see read state yet — #9968).
const EMAIL_MESSAGE_ACTIONS = Object.freeze(['archive', 'delete']);
const NO_MESSAGE_ACTIONS = Object.freeze([]);

export const SLACK_MEMBER_ID_PATTERN = /^[UWB][A-Z0-9]{2,31}$/;
export const SLACK_CHANNEL_SELECTION_LIMIT = 25;
export const SLACK_APP_TOKEN_PATTERN = /^xapp-[a-zA-Z0-9-]{4,508}$/;
export const SLACK_CHANNEL_ID_PATTERN = /^[CGD][A-Z0-9]{2,31}$/;

// `abuseGuardSource` names the Abuse Guard policy (PRIVATE_UNTRUSTED_CONTENT_SOURCES) that screens
// this account's inbound text.
export const MESSAGE_ACCOUNT_TRANSPORT = Object.freeze({
  gmail: Object.freeze({ sendVia: 'api', email: true, modelTriage: false, syncModes: Object.freeze(['unread', 'full']), readState: true, supportsBodyRefresh: false, actions: EMAIL_MESSAGE_ACTIONS, abuseGuardSource: 'email' }),
  outlook: Object.freeze({ sendVia: 'playwright', email: true, modelTriage: true, syncModes: Object.freeze(['unread', 'full']), readState: true, supportsBodyRefresh: true, actions: EMAIL_MESSAGE_ACTIONS, abuseGuardSource: 'email' }),
  teams: Object.freeze({ sendVia: 'playwright', email: false, modelTriage: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'email' }),
  // PortOS-owned chat bridges (#22244): a linked login on this machine, paired from Messages, with its
  // session in the encrypted bridge store. A chat reaches a conversation, never a mailbox.
  telegram: Object.freeze({ label: 'Telegram', sendVia: 'bridge', email: false, modelTriage: false, bridge: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'messages' }),
  slack: Object.freeze({ channelSelection: 'slackChannelIds', label: 'Slack', sendVia: 'bridge', email: false, modelTriage: false, bridge: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'messages' }),
  signal: Object.freeze({ bridgeActivityOwner: 'live', label: 'Signal', sendVia: 'bridge', email: false, modelTriage: false, bridge: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'signal' }),
  whatsapp: Object.freeze({ bridgeActivityFormat: 'chat-export', label: 'WhatsApp', sendVia: null, email: false, modelTriage: false, bridge: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'messages' }),
  imessage: Object.freeze({ bridgeActivityOwner: 'reader', label: 'iMessage', sendVia: 'bridge', email: false, modelTriage: false, bridge: true, syncModes: Object.freeze(['full']), readState: false, supportsBodyRefresh: false, actions: NO_MESSAGE_ACTIONS, abuseGuardSource: 'imessage' })
});

export const MESSAGE_ACCOUNT_TYPES = Object.freeze(Object.keys(MESSAGE_ACCOUNT_TRANSPORT));

/** Inbox triage filters: an evaluation's recommended action, or `untriaged` for none yet. */
export const MESSAGE_TRIAGE_FILTERS = Object.freeze(['reply', 'review', 'archive', 'delete', 'untriaged']);

/** Account types that run through a PortOS-owned bridge including the local Messages.app adapter. */
export const BRIDGE_ACCOUNT_TYPES = Object.freeze(MESSAGE_ACCOUNT_TYPES.filter(type => MESSAGE_ACCOUNT_TRANSPORT[type].bridge === true));

export function isBridgeAccountType(type) {
  return MESSAGE_ACCOUNT_TRANSPORT[type]?.bridge === true;
}

export const ALL_SYNC_MODES = Object.freeze(['unread', 'full']);

/** Sync modes an account type can honor; an unknown type keeps every mode (the provider dispatch rejects it). */
export function syncModesForAccountType(type) {
  return MESSAGE_ACCOUNT_TRANSPORT[type]?.syncModes ?? ALL_SYNC_MODES;
}

/** The mode an omitted request selects for this account type. */
export function defaultSyncModeForAccountType(type) {
  return syncModesForAccountType(type)[0];
}

/** Whether sync can measure read/unread for this account type; `false` means state is unknown, not "read". */
export function accountTypeHasReadState(type) {
  return MESSAGE_ACCOUNT_TRANSPORT[type]?.readState ?? true;
}

export function actionsForAccountType(type) {
  return MESSAGE_ACCOUNT_TRANSPORT[type]?.actions ?? NO_MESSAGE_ACTIONS;
}

export function sendViaForAccountType(type) {
  return MESSAGE_ACCOUNT_TRANSPORT[type]?.sendVia ?? null;
}

export function accountTypeCanSend(type) {
  return sendViaForAccountType(type) !== null;
}

/**
 * The account an email-shaped workflow (privacy opt-out / update requests) should
 * draft from: enabled, able to send, and able to reach an email address. A
 * provider API transport is preferred over browser automation because it returns
 * a definite result; otherwise the first match in the caller's order wins.
 * Accounts arrive from `listAccounts()` (derived `canSend`), which stays the
 * gate: an account without `canSend: true` is never picked.
 */
export function pickEmailSenderAccount(accounts = []) {
  const eligible = accounts.filter(account =>
    account.enabled !== false && account.canSend === true && MESSAGE_ACCOUNT_TRANSPORT[account.type]?.email === true);
  return eligible.find(account => sendViaForAccountType(account.type) === 'api') ?? eligible[0] ?? null;
}
