# Google Workspace in PortOS

Use one Google OAuth setup for the deterministic Gmail and Calendar clients. Enable only the product APIs you need in the same Google Cloud project, then authorize the intended Google account in Messages or Calendar → Config. Google’s [Standard Tier](https://developers.google.com/workspace/guides/quota-usage-tiers) does not require Cloud Billing. PortOS does not enroll the project in Scaled Tier.

Calendar no longer offers Claude as a sync provider. If an existing Calendar account used that route, open **Calendar → Config**, expand it, and choose **Switch to Google OAuth**. Confirm the intended Google account and then discover or select the calendars before syncing. Switching does not delete old events or change credentials. The old sync URLs return a retirement error instead of calling Claude or silently using a different credential.

## Agent access is not part of this connection

Use this connection to view and sync Gmail and Google Calendar or take actions in their regular views. Gmail triage, AI drafts, and Gmail-backed Tribe outreach require a separate Google-approved connector. Ask and Voice skip Google Calendar events in their Calendar lookups. Outlook and Teams can still use AI triage, which now learns only from corrections with a verified Outlook or Teams source.

Google’s [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/) and [rollout announcement](https://workspace.google.com/blog/product-announcements/built-for-trust-and-control-new-ai-agent-protections-and-developer-tools-in-google-Workspace) require Google’s Workspace MCP or CLI for model-driven use, with technical enforcement announced for February 1, 2027. A future agent integration must use the official interface with dedicated agent OAuth, minimal scopes, Google’s approval flow, and the applicable retention and revocation rules. Do not fall back to REST on refusal, persist source results as long-lived Brain memory, or reuse this operator OAuth session. This change does not install an agent connector or certify unrestricted local shell agents or existing external integrations.
