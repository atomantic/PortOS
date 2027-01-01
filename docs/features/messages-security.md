# Untrusted content in Messages and forge automation

PortOS screens complete input before model analysis, bounds that analysis to the configured tool-free provider, and checks fresh records and authority before any effect. Private message analysis stays on loopback. A classification result does not authorize disclosure, execution or a forge action.

## Configure an install

Review **Models → Abuse Guard**, the selected analysis providers in **Chief of Staff → Schedule**, and the source-specific settings for Messages or Stacker News. Install or repair the dedicated Prompt Guard classifier from its setup surface. Invalid configuration, unavailable required stages, and input the classifier cannot fully cover stop processing. Review the resulting notification or stage status before retrying.

The optional [Local Classifier](../JEV_SETUP.md) decision service handles certain closed-set decisions after screening. Start in shadow mode to compare outcomes without letting it decide. In **prefer** mode it can abstain and fall through to text analysis. In **only** mode an abstention skips the item and records a reason. Stacker News uses it for escalation, while routine handling still needs the configured text and vision stages.

## Forge roles and actions

- **Issue Reconcile** handles issue text from the repository owner or a verified write collaborator after screening accepted evidence and outside discussion.
- **PR Reviewer** handles outside PR intake in stages. Configure the exact providers under **Chief of Staff → Schedule → PR Reviewer**. The automated screening and analysis stages do not execute contributor code. A pull request it cannot read in full (GitHub refuses the diff, or it is too large), or whose screening ends as uncertain, is named in Review Hub once per revision, and the run goes on with the next one. It stays unreviewed and a later run tries it again. A run you start for one pull request ends with that reason instead.
- Outside issues and comments stay in the GitHub notifications inbox. Claim an issue from its app's **Issues** tab to start work on it.
- Merge on green holds a queued pull request to its bound head and current CI before merging. Labels and comments alone grant no authority.
- Eligible GitHub PR notifications expose **Merge**, **Do:Review** and **Untrusted:Review**. Merge reads current checks and readiness, binds to the checked head and records success after GitHub confirms. The manual **Also run Untrusted:Review on the Run with provider** option overrides the eligibility stage for that run. The final review keeps its own configured provider.
- Automatic **Untrusted:Review** leaves same-repository GitHub Dependabot updates to **Dependency Updates** or manual handling. It skips only when GitHub confirms the official bot identity and that the PR is not from a fork. It does not approve, merge, or mark the PR safe. An explicitly targeted manual review still runs the normal security scan.

Message triage produces recommendations. Replies remain drafts until the existing send authorization flow acts. Keep draft review and provider setup separate from permission to deliver a message.

## Newsletters

**Comms → Newsletters** groups the bulk mail in a Gmail account's synced inbox by list and offers two things: ask the sender to stop, and clear the old mail. It works from mail headers with fixed rules. No message content reaches an AI provider, and the voice agent can neither read the list nor press its buttons. Outlook is synced through the browser, which gives no header access, so it shows a short note instead.

Sync keeps the parsed `List-Unsubscribe`, `List-Unsubscribe-Post` and `List-Id` headers with each message. For mail cached before that, choose **Scan for newsletters**, which asks Gmail for headers only. Mail that was not scanned is counted separately from mail that has no unsubscribe header. Mail in Spam is left out, because answering it confirms a live address. Opening the page or scanning never contacts a sender and never moves mail.

### How a request is sent

The row shows the method and the destination. Your click on **Unsubscribe** is the consent for that one request. There is no button for all lists and no schedule, and agent sessions are refused.

| The sender gives | What the click does |
| --- | --- |
| An https address that passes the one-click checks | PortOS sends one POST with the body `List-Unsubscribe=One-Click` ([RFC 8058](https://www.rfc-editor.org/rfc/rfc8058)), without cookies |
| Any other web address | The page opens in your own browser. PortOS does not fetch it or record an outcome |
| Only an email address | PortOS creates a draft to that one address and sends it through the normal Messages sender. Extra recipients in the address are ignored or refused |

The one-click checks are:

- Both headers are present exactly once and the address is https.
- The topmost `Authentication-Results` header was written by `mx.google.com` and reports a DKIM pass. A copy further down can come from the sender and is ignored.
- The signature Gmail verified covers both unsubscribe headers. Gmail names it by domain and the start of its `b=` value, which identifies the `DKIM-Signature` header and its list of covered headers.
- The address resolves to a public host. PortOS connects to the address it checked and does not follow redirects.

These checks prove that the signing domain wrote the headers, not that it is the sender you expect, so read the destination. PortOS relies on Gmail to add its own result above the sender's headers. It cannot verify that for mail which reached the mailbox another way, such as an import.

### What the status means

PortOS saves the request before it contacts anyone, so a double click or a second tab sends one request.

- **Requested**: the server accepted the request or Gmail sent the email. Only the sender can end the subscription.
- **Failed**: nothing was sent, or the server refused or redirected the request.
- **Unknown**: the answer was lost, the server reported an error, or PortOS stopped in between. PortOS never repeats the request by itself. For an email, check Sent Mail and record the outcome in **Drafts**.
- **Still sending**: mail from the list arrived more than 10 days after the request.

Requests are stored in `data/messages/unsubscribes.json` on this machine, are included in backups and are deleted with the account.

### Clear old mail

**Archive all from this list** and **Move all to Trash** ask for confirmation with the exact count, then act on those messages only. Mail that arrives while the question is open stays. Messages that Gmail did not confirm as moved stay in the list and are reported. Trash can be restored in Gmail, and PortOS never deletes this mail permanently. The count covers the synced inbox, not older mail that PortOS has not cached.

## Send later

An approved draft in **Comms → Drafts** offers **Send later** beside **Send**, for accounts that can send. Choosing a time is your consent to that one send, so an agent session cannot choose it. It can still cancel one.

- The draft shows its time in your browser's local time, with **Change**, **Cancel** and **Send now**.
- Editing the recipients, subject or body, withdrawing approval, approving again and deleting the draft all cancel the time.
- At the chosen time PortOS runs the same checks as **Send**. The draft loses its time in the same write that starts the send, so a restart, a second timer or **Send now** cannot send it twice.
- If PortOS was off or asleep, it sends up to 30 minutes late. After that it does not send. The draft stays approved without a time. For the first minute after a start, due messages wait for the accounts to connect.
- A missed, refused or failed send is never tried again by itself. You get a **Scheduled Message Problems** notification that links to Drafts and contains no message text or address. If PortOS cannot tell whether the message left, the draft shows **Delivery unknown** until you record the outcome.
- Restoring drafts from a backup clears every send time, because the message may have been sent since the backup.

For API clients, `PUT /api/messages/drafts/:id/schedule` takes `{ "sendAt": "<ISO 8601 time with a zone>" }` and `DELETE` on the same path cancels it.

## Disappearing messages

PortOS keeps no copy of a message its sender set to disappear, in Messages or the Timeline:

| Chat source | Skipped |
| --- | --- |
| Signal linked device | Disappearing and view-once messages |
| Signal Desktop sync | Messages with a disappearing timer, view-once messages and deleted messages |
| Telegram | Messages in a chat with an auto-delete timer and self-destructing media |
| WhatsApp bridge | Disappearing and view-once messages |

iMessage, Slack, and the WhatsApp and Discord export importers apply no such filter. PortOS keeps what they provide.

Earlier versions stored some of these messages from Signal Desktop, Telegram and WhatsApp history sync. The first Signal Desktop sync after upgrading deletes the Timeline events for flagged messages still in Signal's database, and retries on the next sync if that fails. Every later sync deletes the Timeline events of messages the sender deleted for everyone, which Signal Desktop keeps as erased rows, so a deleted message does not keep its Timeline copy. A Telegram sync deletes the cached row and Timeline event for each disappearing message it still finds in recent history. Messages that already expired at the source, or that fall outside that history, cannot be identified. Remove them with **Purge history** for a Signal conversation, or **Manage imported data** on the Timeline for a whole source. Deleting a Telegram account deletes its Messages cache.

Stored WhatsApp copies carry no timer, so PortOS cannot find the disappearing ones for you. If you paired WhatsApp with an earlier version, use **Clear cache** on the account in **Comms → Config**, then delete the `whatsapp` source under **Manage imported data** on the Timeline. Both remove every WhatsApp message PortOS holds, including imported chat exports, which you can import again.

Existing database backups keep their copies.

## Connect a Slack workspace

1. Create an internal Slack app in the workspace you want to connect. Enable Socket Mode and generate an app-level token with `connections:write`. Use a separate app profile for each internal app. [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
2. Open PortOS at its private HTTPS address. In Slack's **OAuth & Permissions**, add that origin followed by `/messages/config` as a redirect URL. The browser returns to this address after consent. Leave token rotation disabled and install to a workspace rather than organization-wide. [Slack OAuth installation](https://docs.slack.dev/authentication/installing-with-oauth/)
3. In **OAuth & Permissions → User Token Scopes**, grant `channels:read`, `channels:history`, `groups:read`, `groups:history`, `im:read`, `im:history`, `mpim:read`, `mpim:history` and `chat:write`. In **Event Subscriptions → Subscribe to events on behalf of users**, add `message.channels`, `message.groups`, `message.im` and `message.mpim`. [Slack Events API](https://docs.slack.dev/apis/events-api/)
4. In PortOS **Settings → Credentials → Slack workspace apps**, upload or paste JSON with your profile names, Slack client IDs and client secrets. The suggested profile name for a single app is `default`.

   ```json
   [
     { "name": "default", "clientId": "<client-id>", "clientSecret": "<client-secret>" }
   ]
   ```

5. In **Comms → Config**, add a Slack account. Enter the profile name and app-level token, then choose **Authorize workspace in Slack**. Use the same browser tab for the return to PortOS. Once paired, choose which channels to include and use **Comms → Sync** to load their recent history. DMs and group DMs are included automatically.

PortOS stores both Slack tokens in the machine-local encrypted bridge session for the account. Backups exclude that session. Deleting the account removes the local login and attempts to revoke the user's token if the bridge is connected. Slack may require workspace administrator approval for app installation. PortOS fetches up to 20 direct or group DM conversations and the latest 20 messages in each synced conversation. Replies to a cached Slack message use its conversation and thread after the draft is approved.

## Connect Telegram

In **Comms → Config**, add a Telegram account and follow the pairing flow to link the intended Telegram login. PortOS stores the linked session in the encrypted, machine-local bridge store at `data/messages/sessions/`; backups exclude these sessions. Replies use the normal draft review flow.

## Connect WhatsApp

In **Comms → Config**, add a WhatsApp account and scan the pairing QR code with the intended WhatsApp account's **Linked devices** settings. The linked session is stored in the encrypted, machine-local bridge store at `data/messages/sessions/`, which backups exclude. WhatsApp is receive-only in Messages; it does not send replies.

## Optional chat bridge dependencies

Telegram and WhatsApp install their separately pinned SDKs when pairing or reconnecting an enabled, already-paired account. Boot skips unconfigured or disabled bridges; explicitly unlinking a saved account can also load its SDK. The first use needs access to the public npm registry. PortOS verifies the lockfile integrity and installs without npm lifecycle scripts; it does not change the encrypted session format or require pairing again after upgrade.

## Link Signal

In **Comms → Config**, add a Signal account and choose **Link Signal**. In Signal on your phone, open **Settings → Linked devices** and scan the QR code. Choose **Finish linking** in PortOS. Add a separate Messages account for each Signal login. The earliest linked-device pairing on this install sets the cutoff. With a bridge paired, its live messages feed the Timeline and Tribe, while **Comms → Signal** imports Signal Desktop history dated before the cutoff. The Signal tab shows the local pairing date. Signal's linked-device interface has no history lookup.

The bridge runs on macOS and Linux. Existing Java installs can use Java 25 or newer. Without Java, start a local Docker engine and begin Signal pairing. PortOS verifies and installs the pinned Linux signal-cli native release, then runs it without a JVM or published port. On Apple Silicon or another ARM host, Docker must support linux/amd64 emulation. The container can reach Signal but mounts only its read-only binary and the bridge’s private data. RPC is passed through subprocess pipes and is not kept in Docker logs. PortOS does not install or start Docker.

The daemon’s identity keys stay under `data/messages/sessions/signal/`, outside backups and federation. Installed native runtimes are reused on reconnect; starting pairing can install a missing native runtime. Neither route changes the existing linked-device data layout.

Signal replies use the normal Messages draft approval flow. Unpairing unregisters the linked device and deletes its local signal-cli data. To remove a remaining device entry from Signal, use **Linked devices** on the primary phone. Signal's [JSON-RPC reference](https://github.com/AsamK/signal-cli/blob/v0.14.11/man/signal-cli-jsonrpc.5.adoc) describes the sidecar interface.

The local Signal Desktop history reader is separate from the linked-device bridge. It loads its pinned snapshot driver on the first read of a present local database, not when sync is off. Its read-only behavior, OS access requirements, and saved sync state are unchanged.

In **Comms → Signal**, saving exclusions removes matching messages from Signal inbox caches and prevents the bridge and Desktop reader from importing blocked conversations. **Block and purge** also removes PortOS activity and automatic touchpoints for the conversation. **Purge history** removes cached and imported copies without creating an exclusion. These actions leave Signal itself untouched.

### iMessage on macOS

Add iMessage under **Comms → Config** on a PortOS host running macOS. Each install can have one iMessage account, using the Apple ID currently signed in to Messages on that Mac. Grant the PortOS process Full Disk Access to read Messages and grant macOS Automation permission for Messages.app if prompted on the first send. PortOS stores no separate Apple login.

**Comms → Sync** imports recent incoming iMessages into the machine-local inbox cache for drafting replies. The iMessage settings and scheduler still control Tribe and Timeline ingestion. Blocking a handle also removes matching messages from the PortOS inbox cache and prevents future imports. **Block and purge** additionally removes matching imported activity and automatic touchpoints. Purging a conversation clears its imported activity and cached inbox messages. These actions leave Apple Messages itself untouched.

Replies go to the existing direct or group conversation through the standard draft approval and Send actions. PortOS checks for a new sent row with the exact text in that conversation before marking the draft sent. If Messages.app reports an error or fails to record the send, check the conversation in Messages.app before reconciling the draft. Some macOS versions exhibit this behavior on group sends. [Messages.app group-send behavior](https://imsg.sh/groups.html#tahoe-ghost-row-failure)
