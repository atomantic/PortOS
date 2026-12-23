# Eidoverse Worlds

Use **Settings → Features → Install & enable** to set up Eidoverse Worlds and the companion video runtime. The toggle alone does not install dependencies. Use the managed app's **Git** tab to inspect both checkouts. **Update both** pulls both checkouts and reinstalls the Worlds server and client dependencies from their Bun lockfiles before restarting the running app. A failed install leaves the process running, and a failed restart reports the last available PM2 error line. **Sync fork only** updates the supported fork without changing local checkouts. Branch changes require a clean checkout and preserve local commits.

When the app uses a fork, the world banner tells you about checkout updates you can actually pull. If the connected GitHub account can push and the fork or its configured deployment branch is behind, **Review fork sync** opens the Git tab. **Sync fork & update app** confirms the GitHub branch changes, fast-forwards the fork's upstream branch, and merges that branch into the configured runtime branch (such as `portos`) before updating the checkout. Without push access, normal updates only pull from the fork's deployment branch; they never publish GitHub changes.

Keep the Worlds sequencer on loopback port 8940 and open the world through PortOS, including the fullscreen `/eidoverse/solo` view. Exposing the sequencer directly bypasses PortOS admission. Back up the machine-local world history and assets in `data/eidoverse/worlds`. Disabling the feature hides it and stops automatic startup. Review separately configured jobs as well.

## PortOS Commons

Open the launch view or run the projection explicitly to update the Commons. It projects bounded local signals without copying private records into the world. User labels and aliases remain separate. The optional scheduled projection is disabled by default. If the renderer reports unavailable, check the managed app and its assets first.

### Protocol v4 enrollment

Your browser identity and the PortOS resident are separate. The Worlds page explains whether setup is missing, the resident needs access, or projection requires an Owner grant. **Resolve with agent** diagnoses the local setup and may apply the runtime's documented local repairs, without reading or printing credentials; it ends with the repair applied or the runtime's exact refusal. **Retry projection** is available after setup changes.

For a local managed runtime that supports scoped enrollment, PortOS enrolls its resident automatically: after a successful Eidoverse update and when a projection finds no resident. **Connect resident** remains as a manual retry. The selected world and running sequencer are verified before PortOS issues a credential for just that world. PortOS stores the secret privately on this machine; Eidoverse stores only its digest. Existing credentials are never replaced. A host-wide door key, if your runtime requires one, remains a separate setting.

When the selected world has no save yet, PortOS founds it for the resident: it stops the managed sequencer for a few seconds, runs the Worlds CLI's `found` command with the resident's account as owner, and restarts it. A legacy save or an interrupted conversion is never founded over. So on a new install the Chief of Staff owns its world from the start, with no sign-in or setup step.

The managed sequencer treats a typed name as an account there (`TRUST_NAMES`). PortOS sets this from its preload, only for the loopback-bound managed port. A web page open in a browser on the same machine can reach a loopback port without going through PortOS, so the preload also answers 403 to any request with a non-loopback `Host`, and to any request whose `Origin` is not the sequencer's own unless the PortOS proxy forwarded it. The proxy admits only you, and federated visitors always join as guests, which `TRUST_NAMES` never applies to. An update that changes the preload restarts a running sequencer once when PortOS starts. Your name from **World Design** is your stable Eidoverse identity: the Eidoverse page joins with it as both name and account. Whenever the resident's presence opens as an owner, it grants that identity **Owner** too, after reading its actor id through a spectator join that never takes over your open world tab. A guest identity is never granted. Set `TRUST_NAMES` yourself in the runtime's `.env.portos` to override this.

If the world exists but the resident is not an owner (for example one you founded in the browser), PortOS grants the resident **Owner** as your name account, after Eidoverse reports that account as an owner. It first looks as a silent spectator and grants only when you are not in the world and don't join within a few seconds, because joining as your account would take over your open world tab. Eidoverse records the grant as yours. The notice on the Worlds page states why the last attempt waited: your name is not an owner, you are in the world, or no Eidoverse name is set.

A world translated from an old save can be owned by imported identities, names that came over with no account. Joining as your name for the first time would give it a fresh identity, after which the runtime's `bind` refuses to hand it the imported owner's roles. So when an imported owner's name matches yours and your typed-name account has never joined, PortOS does not join as you. It reads the runtime's identity directory and the resident's own view of the world's roles, without writing either, and the notice explains the state. **Resolve with agent** can then stop the runtime and bind that imported owner to your typed-name account with the runtime's `tools/operator/operator-repair.ts bind`.

For a custom endpoint, use your runtime's operator enrollment process instead. Set `PORTOS_EIDOVERSE_AGENT_TOKEN` in the PortOS server environment to that enrollment's token. When the sequencer also requires a join token, configure `PORTOS_EIDOVERSE_JOIN_TOKEN` there. Both settings are server-only. For the default managed loopback runtime, PortOS also reads these keys directly from the private install-root `.env`, so it can use a newly provisioned credential without a restart. An explicitly configured WebSocket endpoint requires exported credentials; it never receives the default local file's credential. Use the loopback sequencer or a private TLS endpoint. The agent credential selects the v4 connection. Older supported runtimes use the legacy connection without these settings.

If a projection finds no resident or no Owner grant, PortOS runs the automatic setup and retries the projection once. If setup can't finish yet, **System Tasks** shows a configuration block and **Review Hub** shows how to fix it. The scheduler retries at its next normal slot. Only a successful projection clears the incident. Startup itself issues no credentials; the next projection (opening the Eidoverse page, or the schedule) triggers enrollment.

CoS presence, chat and **Refresh World** all use the resident's Owner grant. PortOS checks the role for the enrolled opaque identity. If you revoke it in Eidoverse, PortOS grants it again only after its server restarts. The v4 connection keeps your own identity and world ownership in place.

The Mind's orientation reports the resident socket separately from runtime availability. After a disconnect, the next local chat or say call attempts to reopen the socket with the existing resident credentials. If the world remains unreachable, the tool reports `EIDOVERSE_WORLD_NOT_CONNECTED`. A dropped send without an acknowledgement has unconfirmed delivery and is never replayed automatically.

If the world was translated, Refresh World reads the translated objects and checks the author's opaque identity before adopting PortOS-managed entities. Bind a carried agent identity to its enrollment using the runtime's operator workflow if the translation left it unbound. After a connection interruption, the next refresh reads the latest world before issuing writes. New managed objects carry a stable projection key in the same transaction as creation. This lets refresh recognize a create whose acknowledgement was lost. Refresh uses the existing v4 world and never runs the translator.

The disposable-world regression uses [the synthetic legacy log](../../server/test/fixtures/eidoverse-v4-portos-world.jsonl). Copy it as `log.jsonl` under `portos-fixture` in a fresh Worlds data directory. Translate that copy with the [pinned runtime's operator procedure](https://github.com/atomantic/eidoverse-worlds/blob/b15fb45971f99706d8a2ea9ebd35427144549f01/docs/operator/TRANSLATING-OLD-WORLDS.md). Start that runtime on a separate loopback port with a scratch token registry containing enrollments named `fixture-cos` and `fixture-ungranted`. Set `PORTOS_EIDOVERSE_TEST_WS_URL`, `PORTOS_EIDOVERSE_TEST_HTTP_ORIGIN`, `PORTOS_EIDOVERSE_TEST_AGENT_TOKEN`, and `PORTOS_EIDOVERSE_TEST_UNGRANTED_TOKEN` for the disposable endpoint, then run `npm test --prefix server -- services/eidoverse/eidoverseWorld.runtime.test.js -t 'translated v4'`.

## Federated guest travel

Use the **Federation Terminal** or a destination button. Both owned installs need guest-capable runtimes and the receiving host's resident presence enabled. The source operator presence leaves before the destination opens. The resident stays home.

A time-limited guest ticket grants access to the destination guest renderer. It carries no PortOS API, construction or host authority. Ending a visit, expiry or losing the peer closes its sockets. Guest chat stays bounded to the live visit. The Mind needs its separate default-off travel grant, and local world writes have their own grant. See [guest chat](../decisions/2026-09-05-eidoverse-guest-chat.md) and [peer administration](./peer-administration.md).

## Foundations and controllers

Review local authored foundations before promoting a shared baseline. Promotion requires resilience evidence. Publishing makes the approved package available to eligible peers. Withdraw it before deleting the owned foundation. Inherited packages keep their original provenance and stay separate from local foundations. See [federated foundations](../decisions/2026-09-18-federated-eidoverse-foundations.md).

Controllers run shipped deterministic definitions. Explicitly opt in to world delivery if wanted. Check controller status after failures or configuration changes. See [Eidoverse Video](../EIDOVERSE_VIDEO.md) for capture and replay.

When the world-save check blocks an update, **Resolve with agent** can prepare and validate an upgrade on a private scratch copy. It does not move live saves, assign ownership, or bypass the check. System task incidents offer the same handoff in Review Hub and System Tasks when built-in recovery cannot complete.

## Updating Eidoverse with older world saves

The managed Eidoverse update checks saves before changing Git branches or
restarting the sequencer. The old `log.jsonl` format is incompatible with the
current sequencer, even if the site's HTTP page loads. An interrupted
conversion (`translation.lock`) or unrecognized `world.jsonl` also stops the
update when it affects the selected world. Other worlds are reported as
warnings when the selected world is known and present. If there is no confirmed
selection, the check blocks on any incompatible save rather than guessing.

The recognized marker is the v4 `eidoverse-log` genesis in `world.jsonl`.
A newer or unknown marker must be reviewed before updating. This disk check
is not a test of world replay, browser join, or
PortOS agent presence/projection. A current-format world can open in the browser
while an older PortOS world client is refused with WebSocket code 4005.
The managed Eidoverse update handles the separate Eidoverse checkout;
PortOS's own `update.sh` and `update.ps1` do not pull Eidoverse forward.

### Recover an older save from Update

Sign in to Eidoverse as an existing owner of the selected world in the same
browser. If you signed in after opening PortOS, reload PortOS so its connection
can use the current sign-in. Then choose **Update** on the Eidoverse page or
the managed app's Git tab. If Git is already current, use **Check saves &
update** in the Git tab; if the UI wants to sync the fork first, choose
**Update from published branch** to keep the reviewed deployment target. A configured world-scoped resident credential can
also prove ownership, but only if the resident was already a bound owner.
Enrollment, a matching display name, or the PortOS operator role alone does
not make an account a world owner.

For a single selected legacy world, PortOS resolves and stages the exact
reviewed deployment commit. It rehearses on private copies of the log, poses
and referenced model originals. If the installed checkout is clean and can
fast-forward and the reviewed runtime proves an existing bound owner, the
managed update proceeds without a separate conversion command. A fork sync can
change the target: finish that separately, then run **Update** against the
resulting deployed branch. Other saves are not converted.

The first rehearsal uses empty asset and identity directories and a temporary
custody key. Its report identifies the original models referenced by the save.
PortOS copies only those regular, self-contained GLB or VRM files from the
managed optimized store or the registered companion model library. It checks
store filenames against the hashes of their bytes. A second dry run reports
how many originals the importer could hash. PortOS rechecks the source and
copied bytes before showing the verified and missing counts. Rehearsal accepts
up to 256 originals of up to 256 MiB each, with a 2 GiB total limit, and a
refusal names the model and the check it failed.

These counts cover original model bytes, not rendering quality. A scratch
report cannot approve a live migration. The pinned Worlds CLI then reviews the
selected live source with the existing account proof, receives the credential
only through standard input, and binds its approval to the source, target
and credential. No credential or approval appears in PortOS history.

After installing the reviewed version, PortOS stops the managed sequencer and
checks that its loopback listener is closed. The Worlds CLI takes its exclusive
root lease, verifies a backup, converts, and replays the new log to check
existing owner permissions before reopening Worlds. Backups are retained in a
private directory outside the world root under PortOS data. PortOS restarts the
app only if it was running before recovery. A successful update is not a
test of the browser or the separate PortOS resident's projection. After it
succeeds, PortOS enrolls its resident and makes sure it is an Owner (see
[Protocol v4 enrollment](#protocol-v4-enrollment)).

A legacy save PortOS can't convert (no owner account binding) can instead be
set aside: stop Eidoverse Worlds, move every legacy world folder (one holding
`log.jsonl`) out of the worlds directory into a backup location under PortOS
data, and run **Update**. Move them all: while the selected world's folder is
absent, any remaining legacy save still blocks the update, so a stale world
selection can't hide your real save. With no save to convert, the update goes
straight through, and PortOS founds a fresh world owned by its resident. **Refresh World** then projects the
content again; the old save's chat history stays only in the backup.

If an owner has no verified account binding, an asset is missing, or the save
cannot be translated without changing ownership, **Update** stops without
converting the save and offers **Resolve with agent**. Sign in with an existing
owner account and retry if the only blocker is the credential. Don't assign
new ownership to get around the check. A missing apply receipt or incomplete
rollback leaves the root held; don't delete `.world-root-lease` or
`.portos-managed-recovery` or launch the sequencer around them. For an
intentionally shared root, all writers must be stopped or use the compatible
Worlds lease protocol; this workflow only manages the local PortOS runtime.

For interrupted swaps, pre-names saves or unreadable logs, leave the originals
and any lock file in place. Use the target revision's
`tools/import-v1/README.md` to choose the correct recovery path. Do not rename
an old log to `world.jsonl`, delete its directory, or try the legacy importer
on an arbitrary newer or damaged log.
