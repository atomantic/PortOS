# Google Workspace in PortOS

Use one Google OAuth setup for the deterministic Gmail and Calendar clients. Enable only the product APIs you need in the same Google Cloud project, then authorize the intended Google account in **Comms → Config** or **Calendar → Config**. Google’s [Standard Tier](https://developers.google.com/workspace/guides/quota-usage-tiers) does not require Cloud Billing. PortOS does not enroll the project in Scaled Tier.

Calendar no longer offers Claude as a sync provider. If an existing Calendar account used that route, open **Calendar → Config**, expand it, and choose **Switch to Google OAuth**. Confirm the intended Google account and then discover or select the calendars before syncing. Switching does not delete old events or change credentials. The old sync URLs return a retirement error instead of calling Claude or silently using a different credential.

## Agent access is not part of this connection

Use this connection to view and sync Gmail and Google Calendar or take actions in their regular views. Gmail triage, AI drafts, and Gmail-backed Tribe outreach require a separate Google-approved connector. Ask and Voice skip Google Calendar events in their Calendar lookups. A goal check-in gives the AI the date and duration of a reviewed calendar event, but not its note, which starts as the event title. The Activity Digest lists Google Calendar and Gmail events in the Daily Log, but leaves them out of the AI narrative and out of the copy of the entry that Ask and agents read in memory. A calendar event whose account is no longer in PortOS is left out as well. Outlook and Teams can still use AI triage, which now learns only from corrections with a verified Outlook or Teams source.

### Voice and on-screen content

The voice agent reads the page you have open, so views mark Gmail and Google Calendar content with `data-ai-private` (`client/src/lib/aiPrivate.js`). Marked content stays out of the button labels, page title and page text the agent receives. A marked message row or event chip cannot be pressed by voice. The page's own buttons, such as Refresh and the filters, still can.

- When content was left out, "read this page" returns the rest and says why.
- When asked to look at the screen, the agent takes no screenshot while marked content is on screen.
- An image you attach, or a tab you share, is sent as it is, because you chose to show it.
- Where a view cannot tell the provider (Timeline and Tribe calendar entries, message links in Threads), the content is marked. A calendar event counts as Google unless it is known to come from Outlook.

A new view that shows Gmail or Google Calendar content must add the marker.

Google’s [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/) and [rollout announcement](https://workspace.google.com/blog/product-announcements/built-for-trust-and-control-new-ai-agent-protections-and-developer-tools-in-google-Workspace) require Google’s Workspace MCP or CLI for model-driven use, with technical enforcement announced for February 1, 2027. A future agent integration must use the official interface with dedicated agent OAuth, minimal scopes, Google’s approval flow, and the applicable retention and revocation rules. Do not fall back to REST on refusal, persist source results as long-lived Brain memory, or reuse this operator OAuth session. This change does not install an agent connector or certify unrestricted local shell agents or existing external integrations.
