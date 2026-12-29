# Privacy Center

The Privacy Center is the PII (Personally Identifiable Information) management subsystem of PortOS. While the Digital Twin models aesthetic tastes, writing style, chronotype, and goals for AI prompts, the Privacy Center handles Sensitive Identity Data and Personal Records that must be protected, machine-local, and explicitly isolated.

> [!IMPORTANT]
> **Privacy Boundary Contract**: Per ADR [privacy records machine-local](../decisions/2026-08-08-privacy-records-machine-local.md), records stored within the Privacy Center are strictly machine-local. They **NEVER** ride the federation layer, sync buckets, or peer-to-peer share networks, and are never included in LLM prompt contexts unless explicitly requested by the user.

---

## Subsystems

### 1. Vault
The **Vault** is an encrypted, machine-local store for sensitive personal facts:
- Legal name, address, phone, email and date of birth
- SSN, passport and driver's license numbers
- Financial accounts
- Custom records for anything else

Data in the Vault is stored encrypted at rest (`server/lib/vaultCrypto.js`) using a random key that PortOS stores as `PRIVACY_VAULT_KEY` in the install's `.env`. Backups leave the key out, so [save it separately](../BACKUP.md#what-a-snapshot-contains). Reads of personal records, subject-specific counts, and saved website-login metadata require host control. A signed-in operator or a delegated agent session can read them when authentication is enabled. A password-free install allows these reads over a local connection.

#### Website logins
Website logins (`/api/privacy/logins`, type `website_login`) are origin-bound credentials for the [model-blind browser fill](./browser.md#model-blind-website-login-fill): a username, a password and an optional TOTP setup key (raw Base32 or an `otpauth://totp/...` URI), bound to one or more exact origins such as `https://example.com`. A pasted URL is reduced to its origin; there is no subdomain, suffix or scheme matching.

Manage them in **Identity → Privacy → Vault → Website logins**. Each saved login shows its label, masked username and exact origins, plus a **2FA Auto** badge when a setup key is saved. Editing never shows the stored username, password or key: leave a field blank to keep it, or tick *Remove the saved 2FA setup key*.

The secrets live only inside the encrypted payload. Listing returns the label, exact origins, a masked username and `hasTotp`, and never decrypts. Website logins are **write-only secrets**: no endpoint returns the password or setup key, the generic reveal refuses the type, and they never join the twin context, broker scans, change declarations or prompt scrubbing. Only the host-side fill decrypts one, right before typing it into a verified tab. 2FA codes are generated on demand by a dependency-free RFC 6238 implementation (`server/lib/totp.js`).

### 2. Organizations
The **Organizations** registry maintains a list of third-party companies, services, and institutions that hold your personal data (e.g. financial institutions, utility providers, subscription services, medical providers). Each entry tracks:
- Name, category, trust, status and website
- A linked Digital Twin social account
- Contact email, phone, privacy portal URL and mailing address
- Which Vault records the organization holds
- Notes

### 3. Changes Inventory
When changing physical addresses, phone numbers, legal names, or primary emails, choose **Declare change** on the **Changes** tab. It lists each organization that holds the old value in one of three groups: **Needs update**, **Updated** and **Removed**. For an organization that needs an update you can:
- Draft an update email, when the change has a new value and the organization has a contact email
- Mark it updated
- Mark it removed, when it dropped the data

### 4. Data Brokers
The **Data Brokers** module tracks exposure on data brokers, people-search sites, and marketing list aggregators. It manages:
- A case per broker with its status and the date of the next recheck
- A link to the broker's search and opt-out pages, for the steps you do yourself
- An opt-out pass that prepares each request: an email draft in Comms, or the broker's web form with the details to enter. PortOS never sends or submits either one

A broker is searched once per distinct first and last name across the scan-eligible legal names (former names included). It reads as not found only when every search comes back empty; a confirmed match, wall or rate limit stops the remaining searches.

**Consent is per purpose and revocable.** Each household subject holds separate grants (Household drawer), and the scan/opt-out engines refuse — on direct calls and on the automatic recheck schedule alike — without an active grant of the exact purpose:

| Scope | Unlocks | Leaves this machine |
|---|---|---|
| `pii_vault` | Local encrypted vault storage (granted at subject creation) | Nothing |
| `broker_scan` | The read-only exposure scan | Scan-eligible name and city/state, in broker search URLs |
| `broker_optout` | Prepared opt-out requests and their verification re-probes | Full name, email, phone, city/state (and DOB when a broker requires it) |

A vault grant never implies a broker purpose, and a scan grant never implies submissions. Revoking a broker purpose stamps `revoked_at` on its grant rows — the subject, their vault records, and the audit trail stay — so even the undeletable `self` subject can withdraw it.

---

## Historical Digital Twin cleanup

On older installs, a test response could repeat a shared fact in a scorer prompt, its output, or a saved feedback excerpt. Unsharing, replacing or deleting a Vault fact now scrubs these local copies when the scorer template or feedback type identifies them. Existing backup snapshots and other installations have their own copies.

Operators can also run cleanup without changing a Vault record. The endpoint accepts an operator or delegated agent session through the normal API. This command lists completed Digital Twin runs and saved test-response excerpts.

```sh
node scripts/portos-api.js post /api/privacy/twin-history/cleanup '{"action":"list"}'
```

The inventory returns UUIDs, dates and scorer classifications. For a known self-subject fact, submit `{"action":"scrub","recordId":"<vault-record-uuid>"}` to the same endpoint. This removes exact values from recognized scorer prompts, previews, outputs, diagnostics and test-response snippets. Sensitive Vault types are excluded.

Custom or incomplete scorer templates may appear as `unclassified`. When the original fact is gone or the template is unrecognized, use the date and UUID to identify the intended item. Submit `{"action":"delete","kind":"run","id":"<run-uuid>"}` to delete that completed Digital Twin run, or use `"kind":"feedback"` to erase that excerpt while retaining its rating. Mutations report the number of changed items. After a failure, repeat the operation to finish the remaining changes.

## Purge imported Signal activity by handle

Call `POST /api/signal/blocklist/handles` with one handle or an array of handles. Pass `purgeExisting: true` to erase matching imported activity and any touchpoints and audit snapshots for conversations this leaves empty. Signal Desktop keeps the original messages.

```sh
node scripts/portos-api.js post /api/signal/blocklist/handles '{"handles":["+12025550123"],"purgeExisting":true}'
```

The response includes the saved blocklist, newly `added` handles, and the counts of `purged` activity events and removed `touchpoints`. Repeating the request also checks handles already on the list.

## What an erase of Timeline events removes

Erasing imported events, purging a conversation, or deleting a mail or calendar account also cleans the text that PortOS made from those events:

- The Activity Digest in the Daily Log is written again from the events that remain.
- The memory copy of that day changes in the same request, and the digest is removed from its history. Your own text stays in both.
- Saved Ask conversations on this computer lose the title and snippet that they cited from that day, also when they are pinned.
- Saved AI runs for the digest are deleted.

Your other computers clean their Daily Log, memory and memory history when the changed entry arrives. They cannot tell an erase from an edit, so conversations saved in Ask there keep the cited text until they expire after 30 days or you delete them. Pinned ones do not expire. Existing backup snapshots keep their own copies.

## What other deletes remove from saved AI runs

PortOS saves the prompt and answer of an AI run. These deletes also delete the saved runs made from the deleted kind of data:

| Delete | Saved runs that go |
|---|---|
| A Brain capture, person, project, idea, admin item or memory | Every Brain run |
| A Digital Twin document | Every document test and analysis run, and personalized taste questions |
| A taste section reset | Taste summaries and personalized taste questions |
| A memory purge, or an imported conversation | Memory embedding summaries |

All runs of that kind go, not only those that quote the deleted record, because one prompt can quote several. The same applies when the delete arrives from another of your computers. Archiving deletes nothing, and Digital Twin test history stays. Existing backup snapshots keep their own copies.

## Security Model & Data Flow

```mermaid
flowchart TD
    User["User Interface (Identity / Privacy)"]
    Vault["Vault Storage (Postgres privacy_vault_records)"]
    Crypto["AES-256-GCM Encryption (vaultCrypto.js)"]
    Orgs["Organizations & Changes (Postgres DB)"]
    Federation["Federation & Peer Sync"]

    User <-->|Local Read/Write| Crypto
    Crypto <-->|Encrypted At Rest| Vault
    User <-->|Local DB Access| Orgs
    
    Vault -.-x|BLOCKED| Federation
    Orgs -.-x|BLOCKED| Federation
```

1. **Isolation**: No endpoint under `/api/privacy/*` participates in peer sync or cloud-folder share buckets (`data/sharing/`).
2. **Prompt Injection Safety**: Privacy Center records are omitted from default RAG indices (BM25 & pgvector) used by AI agents and Chief of Staff tasks.
3. **Logging**: The server log names the record ID and type when a Vault record is created, changed, deleted or revealed, never its value. Consent grants and withdrawals are kept in the database.
