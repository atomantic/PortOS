import { ServerError } from '../lib/errorHandler.js';
import { actionsForAccountType, MESSAGE_ACCOUNT_TYPES } from '../lib/messageTransport.js';
import { buildMessageBrowserActionScript } from '../lib/messageBrowserIdentity.js';
import { getAccount } from './messageAccounts.js';
import { getMessage, removeMessageFromCache } from './messageSync.js';
import { openProviderPage, getPages, isAuthPage, evaluateOnPage } from './messagePlaywrightSync.js';
import { recordCorrection } from './messageTriageRules.js';
import { UUID_RE, sleep } from '../lib/fileUtils.js';
import { isCdpTab } from '../lib/cdpOriginMatch.js';
import { isProviderUrl } from '../lib/messageProviderHosts.js';
import { liveTabPath } from '../lib/browser/liveTabPath.js';

const PROVIDER_URLS = {
  outlook: 'https://outlook.office.com/mail/',
  gmail: 'https://mail.google.com/'
};

/**
 * Wait for a provider page to be ready (past auth screens).
 * Auto-launches the tab if not open, then polls until auth completes or timeout.
 */
async function ensureProviderPage(accountType) {
  const url = PROVIDER_URLS[accountType];
  if (!url) throw new ServerError(`Unsupported provider: ${accountType}`, { status: 400, code: 'UNSUPPORTED_PROVIDER' });

  // Launch or find the tab
  console.log(`📧 Ensuring ${accountType} browser tab is ready...`);
  const page = await openProviderPage(accountType, url).catch(() => null);
  if (!page) throw new ServerError(`Failed to open ${accountType} browser tab — is portos-browser running?`, { status: 503, code: 'BROWSER_TAB_UNAVAILABLE' });

  // If already on the mail page (not auth), we're good
  if (!isAuthPage(page)) {
    if (isProviderUrl(accountType, page.url)) return page;
    console.log(`📧 ${accountType} tab is not showing ${accountType} — not acting on it`);
    throw new ServerError(`The browser tab is not showing ${accountType} — open ${accountType} in the PortOS browser and retry`, {
      status: 503, code: 'BROWSER_TAB_UNAVAILABLE'
    });
  }

  // Nobody else says that this action waits for a sign-in. The request stays after a timeout: the tab still needs the user.
  const { completeTabHelp, requestTabHelp } = await import('./browser/helpRequests.js');
  const signInTabId = page.id;
  await requestTabHelp({
    targetId: signInTabId, site: url, reason: 'Sign in to your mail here. PortOS needs it to archive or delete messages.',
  }).catch((err) => console.log(`📧 No notification for the ${accountType} sign-in: ${err.message}`));
  const signedInPage = await waitForSignIn(accountType, liveTabPath(signInTabId, { site: url, control: true }));
  await completeTabHelp(signInTabId).catch((err) => console.error(`❌ Could not clear the ${accountType} sign-in notification: ${err.message}`));
  return signedInPage;
}

/** Poll until the user has signed in (up to 2 minutes), then return the provider's page. */
async function waitForSignIn(accountType, livePath) {
  console.log(`📧 Auth page detected for ${accountType} — waiting for login...`);
  const maxWait = 120000;
  const pollInterval = 3000;
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    await sleep(pollInterval);
    const pages = await getPages().catch(() => []);
    const page = pages.find(p => isCdpTab(p) && isProviderUrl(accountType, p.url) && !isAuthPage(p));
    if (page) {
      console.log(`📧 ${accountType} auth complete, proceeding`);
      return page;
    }
  }

  throw new ServerError(`Login timed out — please sign into ${accountType} and try again`, {
    status: 504, code: 'PROVIDER_LOGIN_TIMEOUT', context: { livePath },
  });
}

/**
 * Execute an action (archive/delete) on a message via CDP browser automation.
 * Auto-launches the browser tab and waits for auth if needed.
 */
export async function executeAction(accountId, messageId, action) {
  if (!UUID_RE.test(accountId)) throw new ServerError('Invalid accountId', { status: 400, code: 'VALIDATION_ERROR' });
  if (!['archive', 'delete'].includes(action)) throw new ServerError(`Unsupported action: ${action}`, { status: 400, code: 'VALIDATION_ERROR' });

  const account = await getAccount(accountId);
  if (!account) throw new ServerError('Account not found', { status: 404, code: 'NOT_FOUND' });

  const message = await getMessage(accountId, messageId);
  if (!message) throw new ServerError('Message not found', { status: 404, code: 'NOT_FOUND' });

  if (!MESSAGE_ACCOUNT_TYPES.includes(account.type)) {
    throw new ServerError(`Unsupported provider: ${account.type}`, { status: 400, code: 'UNSUPPORTED_PROVIDER' });
  }
  if (!actionsForAccountType(account.type).includes(action)) {
    throw new ServerError(`${action} not supported for ${account.type}`, {
      status: 501, code: 'ACTION_NOT_SUPPORTED', severity: 'warning'
    });
  }

  // Gmail: use API directly instead of browser automation
  if (account.type === 'gmail' && message.apiId) {
    await executeGmailApiAction(message, action);
  } else {
    const page = await ensureProviderPage(account.type);
    console.log(`📧 ${action} message ${message.id} via ${account.type} browser`);
    const result = await evaluateOnPage(page, buildMessageBrowserActionScript(account.type, message, action));
    if (result?.code === 'MESSAGE_IDENTITY_CONFLICT') {
      throw new ServerError('Cannot uniquely identify this message in the browser. Sync the account and retry, or archive/delete it directly in your mail provider.', {
        status: 409, code: 'MESSAGE_IDENTITY_CONFLICT'
      });
    }
    if (result?.success !== true || result.messageId !== messageId) {
      throw new ServerError('The browser action could not be confirmed. Check your mail provider before retrying; the cached message has been kept.', {
        status: 409, code: 'MESSAGE_ACTION_UNCONFIRMED'
      });
    }
  }

  // Record triage correction if user chose differently than the AI
  const triaged = message.evaluation?.action;
  if (['outlook', 'teams'].includes(account.type) && triaged && triaged !== action) {
    await recordCorrection({
      from: message.from?.name || message.from?.email || 'Unknown',
      triaged,
      source: account.type,
      accountId,
      corrected: action
    }).catch(() => {
      // The provider action already completed. Report persistence failure without
      // leaking mailbox content or turning success into a request to retry it.
      console.error('❌ Message triage correction could not be persisted');
    });
  }

  await removeMessageFromCache(accountId, messageId);
  console.log(`📧 ${action} complete for ${message.id}`);

  return { success: true, action, messageId };
}

/**
 * Execute archive/delete on Gmail via the Google API.
 * Archive = remove INBOX label. Delete = move to trash.
 */
async function executeGmailApiAction(message, action) {
  const { getAuthenticatedClient } = await import('./googleAuth.js');
  const { createGmailApi } = await import('./gmailApi.js');

  const auth = await getAuthenticatedClient();
  if (!auth) throw new ServerError('Google OAuth not configured', { status: 503, code: 'GOOGLE_OAUTH_NOT_CONFIGURED' });

  const gmailClient = createGmailApi(auth);

  if (action === 'delete') {
    await gmailClient.trashMessage(message.apiId);
    console.log(`📧 Gmail API: trashed ${message.id}`);
  } else if (action === 'archive') {
    await gmailClient.modifyMessage(message.apiId, { removeLabelIds: ['INBOX'] });
    console.log(`📧 Gmail API: archived ${message.id}`);
  }
}
