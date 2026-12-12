/** One workspace user session. Web API traffic is scoped by the user's token; app sockets are shared. */
import { randomBytes } from 'node:crypto';
import { chatBridgeMessage } from './chatBridgeMessage.js';
import { SLACK_APP_TOKEN_PATTERN, SLACK_CHANNEL_ID_PATTERN, SLACK_MEMBER_ID_PATTERN } from '../../lib/messageTransport.js';
import { SLACK_USER_SCOPES, slackApi } from './slackApi.js';
import { subscribeSlackSocket } from './slackSocket.js';

const MAX_TEXT_LENGTH = 40_000;
const TS = /^\d{1,12}\.\d{1,6}$/;
const USER_ID = /^[UW][A-Z0-9]{2,31}$/;
const TEAM_ID = /^T[A-Z0-9]{2,31}$/;
const APP_ID = /^A[A-Z0-9]{2,31}$/;
const USER_TOKEN = /^xoxp-[a-zA-Z0-9-]+$/;
const MESSAGES_PER_CONVERSATION = 20;
const DM_LIMIT = 20;
const LIST_PAGE_LIMIT = 12;

const messageId = (channelId, ts) => `slack:${channelId}:${ts}`;
const isChannel = conversation => !conversation.is_im && !conversation.is_mpim;
const isConversation = conversation => SLACK_CHANNEL_ID_PATTERN.test(conversation?.id) && !conversation.is_archived;

const slackDisplay = value => typeof value === 'string' && !SLACK_MEMBER_ID_PATTERN.test(value.trim()) ? value.trim() : '';

export function slackMessageRow(message, conversation, userId, profiles = new Map()) {
  if (message?.type !== 'message' || typeof message.text !== 'string' || !message.text.trim()
    || !TS.test(message.ts) || (message.subtype && !['bot_message', 'file_share', 'thread_broadcast'].includes(message.subtype))) return null;
  const outgoing = message.user === userId;
  const parent = TS.test(message.thread_ts) && message.thread_ts !== message.ts ? message.thread_ts : null;
  const fallback = slackDisplay(message.username);
  const profile = profiles.get(message.user);
  const author = { name: profile?.name, handle: profile?.handle || fallback };
  const peer = profiles.get(conversation.user) || {};
  const subject = slackDisplay(conversation.name) || peer.name || peer.handle || (conversation.is_im ? 'Slack member' : 'Slack conversation');
  return chatBridgeMessage({
    source: 'slack',
    identity: {
      externalId: messageId(conversation.id, message.ts),
      providerMessageId: message.ts,
      threadId: `slack:${conversation.id}`,
      chatId: conversation.id,
      ...(parent ? { inReplyToProviderId: parent } : {}),
    },
    outgoing,
    author,
    recipients: conversation.is_im && conversation.user ? [peer] : [],
    chatType: conversation.is_im ? 'direct' : conversation.is_mpim ? 'group' : 'channel',
    subject,
    bodyText: message.text,
    date: new Date(Number(message.ts) * 1000),
  });
}

export function readSlackSession(session) {
  try {
    const saved = JSON.parse(session);
    return USER_TOKEN.test(saved?.token) && USER_ID.test(saved.userId) && TEAM_ID.test(saved.teamId)
      && APP_ID.test(saved.appId) && SLACK_APP_TOKEN_PATTERN.test(saved.appToken) ? saved : null;
  } catch {
    return null;
  }
}

export function createSlackBridge({ clientId, clientSecret, appToken, onMessage, onStatus, onReconnect }) {
  let authorization;
  let login;
  let unsubscribe;
  let readProfiles = false;
  let profiles;
  const knownConversations = new Map();

  const call = (method, fields, read = false) => slackApi(method, { token: login.token, fields, read });

  async function listProfiles() {
    const found = new Map();
    let cursor = '';
    for (let page = 0; page < LIST_PAGE_LIMIT; page += 1) {
      const result = await call('users.list', { limit: 200, ...(cursor && { cursor }) }, true);
      for (const member of result.members ?? []) {
        if (!USER_ID.test(member.id)) continue;
        found.set(member.id, {
          name: slackDisplay(member.profile?.display_name) || slackDisplay(member.real_name),
          handle: slackDisplay(member.name),
        });
      }
      cursor = result.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return found;
  }

  const cachedProfiles = () => {
    profiles ??= readProfiles ? listProfiles().catch(() => new Map()) : Promise.resolve(new Map());
    return profiles;
  };

  async function listConversations(types, { limit = Infinity, selected } = {}) {
    const found = new Map();
    let cursor = '';
    for (let page = 0; page < LIST_PAGE_LIMIT; page += 1) {
      const result = await call('conversations.list', { types, exclude_archived: true, limit: 200, ...(cursor && { cursor }) }, true);
      if (!Array.isArray(result.channels)) throw new Error('Slack did not return a conversation list.');
      for (const conversation of result.channels) {
        if (!isConversation(conversation) || (selected && !selected.has(conversation.id))) continue;
        found.set(conversation.id, conversation);
        knownConversations.set(conversation.id, conversation);
        if (found.size >= limit || found.size === selected?.size) return [...found.values()];
      }
      cursor = result.response_metadata?.next_cursor;
      if (!cursor) return [...found.values()];
    }
    throw new Error('Slack returned too many pages of conversations. Try again after reducing the channel selection.');
  }

  return {
    beginPairing({ redirectUri }) {
      const state = randomBytes(24).toString('base64url');
      authorization = { state, redirectUri };
      const url = new URL('https://slack.com/oauth/v2/authorize');
      url.search = new URLSearchParams({ client_id: clientId, user_scope: SLACK_USER_SCOPES.join(','), redirect_uri: redirectUri, state }).toString();
      return { step: 'slack-callback', authorizationUrl: url.href };
    },

    async completePairing({ state, redirectUri, code }) {
      if (state !== authorization?.state || redirectUri !== authorization.redirectUri) {
        throw new Error('Invalid or expired Slack authorization. Start pairing again.');
      }
      // Consume before any await. Only this bridge instance can exchange the callback.
      authorization = null;
      const result = await slackApi('oauth.v2.access', {
        form: true, credentials: { clientId, clientSecret }, fields: { redirect_uri: redirectUri, code },
      });
      const user = result.authed_user;
      if (result.is_enterprise_install || !TEAM_ID.test(result.team?.id)) throw new Error('Install the Slack app in a single workspace.');
      if (user?.refresh_token || user?.expires_in) throw new Error('Turn off token rotation for this private Slack app, then authorize it again.');
      const scopes = new Set(typeof user?.scope === 'string' ? user.scope.split(',') : []);
      if (!USER_TOKEN.test(user?.access_token) || !USER_ID.test(user?.id) || !APP_ID.test(result.app_id)
        || !SLACK_USER_SCOPES.every(scope => scopes.has(scope))) {
        throw new Error('Slack did not grant all required user permissions.');
      }
      readProfiles = scopes.has('users:read');
      login = { token: user.access_token, userId: user.id, teamId: result.team.id, appId: result.app_id, appToken };
      return { step: 'done', loginKey: `${login.teamId}:${login.userId}`, identity: { name: result.team.name || login.teamId, handle: login.userId } };
    },

    exportSession: () => JSON.stringify(login),

    async connect(session) {
      if (session !== null) login = readSlackSession(session);
      if (!login) throw new Error('The Slack login is missing. Pair the account again.');
      const { team_id: teamId, user_id: userId, grantedScopes } = await slackApi('auth.test', { token: login.token, includeScopes: true });
      if (teamId !== login.teamId || userId !== login.userId) throw new Error('Slack returned a different workspace login.');
      if (typeof grantedScopes === 'string') readProfiles = grantedScopes.split(',').some(scope => scope.trim() === 'users:read');
      unsubscribe = await subscribeSlackSocket(login.appId, login.appToken, {
        onStatus, onReconnect,
        onEvent(payload) {
          const event = payload?.event;
          if (payload?.api_app_id !== login.appId || (payload?.context_team_id ?? payload?.team_id) !== login.teamId || event?.type !== 'message'
            || !SLACK_CHANNEL_ID_PATTERN.test(event.channel)
            || !['im', 'mpim', 'channel', 'group'].includes(event.channel_type)
            || !Array.isArray(payload.authorizations)
            || !payload.authorizations.some(auth => !auth.is_bot && auth.team_id === login.teamId && auth.user_id === login.userId)) return;
          const conversation = knownConversations.get(event.channel) ?? {
            id: event.channel, is_im: event.channel_type === 'im', is_mpim: event.channel_type === 'mpim',
          };
          const activeLogin = login;
          void cachedProfiles().then(directory => {
            if (login !== activeLogin) return;
            const row = slackMessageRow(event, conversation, activeLogin.userId, directory);
            if (row) onMessage(row, { sent: row.labels.includes('SENT') });
          }).catch(() => console.error('❌ Slack live message could not be mapped'));
        },
      });
    },

    async listChannels() {
      const channels = await listConversations('public_channel,private_channel');
      return channels.filter(isChannel).map(({ id, name }) => ({ id, name: name || id }));
    },

    async fetchRecent(account) {
      const directory = await cachedProfiles();
      const selected = new Set(account.syncConfig?.slackChannelIds ?? []);
      const conversations = await listConversations('im,mpim', { limit: DM_LIMIT });
      if (selected.size) conversations.push(...await listConversations('public_channel,private_channel', { selected }));
      const inbox = [];
      const sent = [];
      for (const conversation of conversations) {
        const { messages } = await call('conversations.history', { channel: conversation.id, limit: MESSAGES_PER_CONVERSATION }, true);
        if (!Array.isArray(messages)) throw new Error('Slack did not return conversation history.');
        for (const message of messages) {
          const row = slackMessageRow(message, conversation, login.userId, directory);
          if (row) (row.labels.includes('SENT') ? sent : inbox).push(row);
        }
      }
      return { inbox, sent };
    },

    async resolveChat(id, account) {
      if (!SLACK_CHANNEL_ID_PATTERN.test(id)) return false;
      const { channel } = await call('conversations.info', { channel: id }, true);
      return isConversation(channel) && channel.id === id
        && (!isChannel(channel) || account.syncConfig?.slackChannelIds?.includes(id) === true);
    },

    maxTextLength: MAX_TEXT_LENGTH,

    async sendText({ chatId, text, replyToId }) {
      const result = await call('chat.postMessage', {
        channel: chatId, text,
        ...(TS.test(replyToId) ? { thread_ts: replyToId } : {}),
        unfurl_links: false, unfurl_media: false,
      });
      if (result.success === false) return result;
      const { ts } = result;
      if (!TS.test(ts)) throw new Error('Slack did not confirm the sent message.');
      return { externalId: messageId(chatId, ts) };
    },

    async logOut() {
      await call('auth.revoke', {}, true);
    },

    async destroy() {
      unsubscribe?.();
      authorization = null;
      login = null;
      profiles = undefined;
      readProfiles = false;
    },
  };
}
