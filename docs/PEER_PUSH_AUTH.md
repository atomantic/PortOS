# Peer record push authentication

Record pushes require a separate shared secret for each pair of instances. The
instance password remains optional. A peer's claimed instance ID, an announcement,
or its network address does not authorize record ingestion.

## Configure a pair

1. Upgrade both instances and sign in to the instance where you want to start
   pairing. The peer must already be registered on both machines, and this
   instance must have the peer's instance password saved on its peer card.
2. On that peer card, select **Generate & pair**. PortOS creates a random secret,
   sends it to the peer's matching record using the saved password for this
   one-time setup request, and stores it locally. The secret is never shown in
   the browser or returned by either API. **Retry pairing** resends the existing
   secret; **Rotate pair secret** creates and sends a new one.
3. Enable sync and choose the desired categories. Pairing alone does not enable
   categories. Category and full-mirror changes are sent to the other machine
   to mirror on its matching peer record. The reciprocal route accepts an
   operator or the paired peer's own credential and refuses unauthenticated
   remote callbacks. A callback mirrors records only: it never lets the peer's
   Chief of Staff tasks run here (see
   [Running a peer's tasks](#running-a-peers-tasks)).
4. Use **Sync now** to retry pending records. A missing or mismatched secret
   returns `PEER_SYNC_AUTH_REQUIRED`; pair the peer from its **Instances** page.
   Disabled peers, non-inbound peers, sync-off peers, and disabled categories
   return `PEER_SYNC_NOT_ADMITTED` before any record, asset, tombstone cursor, or
   subscription write.

The one-time `POST /api/instances/peers/pair-secret` bootstrap accepts a verified
instance-password Basic credential only for the caller's already-registered peer
identity. A scoped peer token cannot call it or change other local peer settings.
Redirects are refused. The saved password is not included in the browser response;
after the peer confirms the generated token, it can be removed from the peer card.

Secrets stay in each machine's local `instances.json` peer configuration, are
stripped from client/socket and announcement payloads, and never travel in record
bodies. The sender attaches `X-PortOS-Peer-Sync-Token` only to
`/api/peer-sync/push`, alongside the scoped peer credential. Use the existing
private transport (Tailscale or HTTPS) to protect credentials in transit.

### Running a peer's tasks

`runsPeerTasks` on the local peer record decides whether a full-mirror peer's
Chief of Staff tasks are imported and run on this machine.

- An operator turning on **Full mirror** here, or adding a peer while **Default
  new peers to full mirror** is on, sets it. **Run this peer's Chief of Staff
  tasks on this machine** on the peer card changes it afterwards.
- When the peer turns on full mirror through the reciprocal callback, it stays
  off until an operator here turns it on.
- Turning full mirror off from either side clears it, and turning it back on
  from the peer does not restore it.
- While it is off, the task sweep applies only the peer's claims, spawn counts
  and completed or blocked status to tasks this machine already holds, so the
  two machines still do not run the same task twice. Tasks that exist only on
  the peer, and its edits to shared ones, are ignored.

The setting is machine-local. It is never sent to a peer or accepted from one,
so each machine is set separately. Peers that were already in full mirror when
this setting was added keep running each other's tasks.

## Peer destinations must serve endpoints directly

All peer HTTP requests refuse redirects, even when a caller requests redirect
following. HTTPS requests also never follow redirects; their redirect response
is non-OK and handled as a peer transport/configuration failure. Configure each
peer address to serve its federation endpoints directly. Redirect failures do
not authorize credential-free retries, address changes, or re-pairing.

## Peer credentials are not operator authority

The instance password is operator authority: whoever holds it can sign in at
`/api/auth/login` and run host commands. A peer must not need it. Once a pair
secret is configured, every peer request (probe, sync, relay socket, media
provider) authenticates with `X-PortOS-Peer-Auth`, an HMAC-SHA256 of the pair
secret bound to the sender's `X-PortOS-Instance-Id`. The secret itself is not
sent, and each direction has a different token.

The receiver maps a verified token to `method: 'peer'`. It authenticates only
the federation surface listed below and the peer socket relay handshake. Every
other route returns `403 PEER_SCOPE_FORBIDDEN` (a plain `403` under `/data/`),
including `/api/commands/*`, even when the request also carries the password
as Basic. It cannot emit socket events and cannot be exchanged for a session,
because it is not the password. A disabled peer's token is refused.

### Peer API surface

`PEER_API_SURFACE` in `server/lib/apiAccessPolicy.js` is the contract; this
table mirrors it. `server/test/guards/modules/apiAccessPolicy.test.js` scans `peerFetch` and
`peerStreamRequest` call sites and fails when this version calls a peer path
the list does not admit.

| Methods | Path | Used by |
|---------|------|---------|
| GET | `/api/system/health/details`, `/api/apps`, `/api/instances/sync-status` | Peer probe |
| GET | `/api/apps/quality-federation` | App quality federation |
| GET | `/api/cos/agents` | Peer socket relay snapshot |
| POST | `/api/instances/peers/announce`, `/api/instances/peers/sync-categories` | Registration handshake |
| GET | `/api/brain/sync`, `/api/brain/reconcile/{checksum,snapshot,manifest}` | Brain sync and parity |
| GET | `/api/memory/sync`, `/api/catalog/sync`, `/api/sync/*` | Snapshot sync. `/api/sync/tombstones/*` is operator-only |
| GET | `/api/catalog/identity/peer/{snapshot,status}` | Catalog identity parity |
| GET | `/api/peer-sync/{manifest,library-manifest,cos-history-manifest,cos-tasks,eidoverse-foundations,cos-agent-archive,record,subscriptions}` | Record, manifest, and archive pulls. `/subscriptions` returns only the subscriptions targeting the calling peer; `/integrity` is operator-only |
| POST | `/api/peer-sync/push` | Record push |
| POST | `/api/peer-media/delete` | Remote media delete (also needs this install's media-delete capability for the peer) |
| POST | `/api/peer-media/copy` | Verify a local gallery file. A request with a digest may fetch missing bytes from the authenticated caller only, with the media-delete grant. |
| POST | `/api/peer-media/release` | Trash a redundant copy and stream from a verified primary, with the media-delete grant. Collection moves also require matching SHA-256 digests. |
| POST | `/api/federation/admin/v1/{preflight,plans,execution/preflight,execution/dispatch,execution/status}` | Peer administration (`planning-v1` and receiver-granted `execution-v1`; each requires a current pair identity and host-local action grant) |
| any | `/api/federation/media/v1/*` | Federated media provider |
| GET | `/api/providers/fleet-host` | Fleet LLM host discovery |
| POST | `/api/providers/fleet-host/key` | Fleet LLM host key |
| any | `/api/eidoverse/travel/federation/*` | Eidoverse guest travel |
| GET | `/data/{images,image-thumbnails,image-covers,image-refs,videos,video-thumbnails,video-poster-thumbnails,music,audio,models,writers-room/works}/*` | Asset pulls and hosted previews |

GET includes HEAD. Paths with `.`/`..`/empty segments or encoded separators
are refused. Brain, memory, catalog and `/api/sync/*` reads also check this
install's sharing settings for the caller (`authorizePeerPull`): a peer whose
category is off is refused with `403 PEER_PULL_FORBIDDEN` for brain, memory,
digital twin, MeatSpace and character reads even without strict mode. Catalog
and the remaining categories retain the warn-first ramp unless
`federation.strictPullAuthorization` is on. Scoped peer credentials bind this
check to the verified peer's registered identity; requests without scoped peer
authentication retain the self-asserted instance header for compatibility, except
that a paired peer's instance id is honored only with its verified pair credential
(or the instance password): claimed bare, every pull route and
`/api/apps/quality-federation` refuse it with `403 PEER_PULL_FORBIDDEN`
(`pair-auth-required`), with or without an instance password.
Brain and memory reads also preserve verified operator/agent sessions and genuine
local connections when the password is off. Scoped peers always use their peer
category grant, including on a local connection.

`POST /api/instances/peers/pair-secret` is a separate Basic-auth bootstrap, not
part of `PEER_API_SURFACE`: it accepts only a verified instance password, binds
the request to the caller's existing peer identity, and stores only that peer's
generated sync secret. A scoped peer token is refused on this path.

Removing an entry is a breaking change for older peers that still call it: they
receive `403 PEER_SCOPE_FORBIDDEN`, and the receiver logs one `⛔ Peer … refused
outside the federation surface` line per peer, method, and path. Adding a peer
call site means adding its entry in the same change.

### Using a peer's image, video, and LLM services

Once a peer card reports **Peer confirmed the matching sync credential**, the
password saved on that card is no longer needed for anything that peer serves
you. Removing it does not affect federated image, video, and audio jobs
(`/api/federation/media/v1/*`), fleet LLM host discovery and key retrieval
(`/api/providers/fleet-host*`), or sync, because each request carries the peer
token. Inference itself goes straight to the host's fleet LLM port with that
host's API key, separate from PortOS authentication.

"Remove the stored password" refers only to the copy of the **peer's** password
saved on your peer card. Keep each machine's own instance password; it protects
that machine's operator routes. **Rotate pair secret** needs the peer's password
again, so save it back on the card when you rotate the secret.

A media host with no instance password still verifies the pair token on the
federation surface, so its provider keeps admitting paired peers. Automatic
pairing requires that host to have an instance password when the pair is set up.

Legacy HTTP Basic is the instance password itself, verified as `method:
'basic'` — but that is narrower than an operator session: it reaches reads and
the federation surface, and every other write refuses it with
`403 HOST_CONTROL_FORBIDDEN` (#16018), including the peer-settings mutations
this pairing flow itself uses (`PUT`/`DELETE` on a peer, connect/reciprocate/probe/sync). Its
holder can already sign in at `/api/auth/login` to obtain the operator session
those routes need. The one exception is the one-time
`POST /api/instances/peers/pair-secret` bootstrap above, which Basic alone is
enough for. See [Operator sessions vs. HTTP Basic](./COMPANION_APP_API.md#operator-sessions-vs-http-basic)
for the full session-vs-Basic contract a companion client needs. The saved
password is used once for pair setup; after the peer confirms the scoped
credential, remove the stored password.

Rollout without breaking older installs:

- The sender sends the token and any stored Basic credential together until the
  receiver's `GET /api/system/health/details` reports
  `peerAuth.accepted: true` for the probe. It then stops sending Basic to that
  peer (`peerAuthAccepted` on the local peer record). A later 401/403 probe
  clears the flag, so Basic returns if the receiver loses its side of the pair.
- An unpaired peer, an older receiver, or one whose secret differs keeps
  receiving Basic, which is still accepted as `method: 'basic'` (also refused
  host control).
- A receiver logs one warning per process when a paired peer still signs in with
  the instance password.
- **Instances** shows a hint on each peer card with a stored password. After the
  peer confirms the token, remove the stored password there. No migration deletes
  stored credentials.

The handshake version is `peerAuth` in `server/lib/schemaVersions/platform.js` (composed into `PORTOS_SCHEMA_VERSIONS` by `server/lib/schemaVersions.js`).

## Existing installations and mixed versions

Existing peer records remain intact. No secret is synthesized or trusted from
network discovery. After upgrading, incoming record pushes pause until the pair
is configured, and existing pending subscriptions can retry afterward. Older
senders cannot authenticate to an upgraded receiver; upgrade and pair them.
Automatic pairing requires the pair-secret bootstrap endpoint on the remote
instance, so upgrade both peers before pairing. New senders retain the record
envelope's existing schema compatibility handling for older receivers, which
ignore the additional HTTP header. An older receiver still needs to upgrade to
enforce admission itself.

An explicit record pull uses the locally configured peer destination and verifies
that the response's source, kind, and record ID match that request. It still
requires local pairing, an enabled peer, sync consent, and category permission.
Discovery may list an unpaired peer; discovery alone cannot admit its record pushes.
Local peer configuration changes require a verified operator session. The
one-time remote bootstrap requires the saved instance password and is restricted
to installing a generated pair secret on the caller's matching peer record.
Existing host-issued operator session tokens also work.

## Peer administration extension

[Peer administration](features/peer-administration.md) provides both bounded planning
(`planning-v1` under `/api/federation/admin/v1/{preflight,plans}`)
and separate receiver-granted execution (`execution-v1` under
`/api/federation/admin/v1/execution/{preflight,dispatch,status}`).
Every endpoint independently requires a current pair identity plus an expiring,
host-local per-action grant (`planning-v1` grants remain planning-only;
`execution-v1` requires explicit receiver confirmation). Basic, a display name,
sync configuration, and network reachability do not authorize them, and paired
credentials still cannot call ordinary host-control routes. Grant setup,
catalog review, and outbound preview are operator-only under
`/api/peer-administration`.
