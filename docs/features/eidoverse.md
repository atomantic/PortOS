# Eidoverse Worlds

Use **Settings → Features → Install & enable** to set up Eidoverse Worlds and the companion video runtime. The toggle alone does not install dependencies. Use the managed app's **Git** tab to inspect both checkouts. **Update both** pulls both checkouts and reinstalls the Worlds server and client dependencies from their Bun lockfiles before restarting the running app. A failed install leaves the process running, and a failed restart reports the last available PM2 error line. **Sync fork only** updates the supported fork without changing local checkouts. Branch changes require a clean checkout and preserve local commits.

When the app uses a fork, the world banner tells you about checkout updates you can actually pull. If the connected GitHub account can push and the fork or its configured deployment branch is behind, **Review fork sync** opens the Git tab. **Sync fork & update app** confirms the GitHub branch changes, fast-forwards the fork's upstream branch, and merges that branch into the configured runtime branch (such as `portos`) before updating the checkout. Without push access, normal updates only pull from the fork's deployment branch; they never publish GitHub changes.

Keep the Worlds sequencer on loopback port 8940 and open the world through PortOS, including the fullscreen `/eidoverse/solo` view. Exposing the sequencer directly bypasses PortOS admission. Back up the machine-local world history and assets in `data/eidoverse/worlds`. Disabling the feature hides it and stops automatic startup. Review separately configured jobs as well.

## PortOS Commons

Open the launch view or run the projection explicitly to update the Commons. It projects bounded local signals without copying private records into the world. User labels and aliases remain separate. The optional scheduled projection is disabled by default. If the renderer reports unavailable, check the managed app and its assets first.

### Protocol v4 enrollment

Your browser identity and the PortOS resident are separate. The Worlds page explains whether setup is missing, the resident needs access, or projection requires an Owner grant. **Resolve with agent** can diagnose the local setup without reading credentials or making changes. **Retry projection** is available after setup changes.

For a local managed runtime that supports scoped enrollment, PortOS enrolls its resident automatically: after a successful Eidoverse update and when a projection finds no resident. **Connect resident** remains as a manual retry. The selected world and running sequencer are verified before PortOS issues a credential for just that world. PortOS stores the secret privately on this machine; Eidoverse stores only its digest. Existing credentials are never replaced. A host-wide door key, if your runtime requires one, remains a separate setting.

When the selected world has no save yet, PortOS founds it for the resident: it stops the managed sequencer for a few seconds, runs the Worlds CLI's `found` command with the resident's account as owner, and restarts it. A legacy save or an interrupted conversion is never founded over. So on a new install the Chief of Staff owns its world from the start, with no sign-in or setup step.

The managed sequencer treats a typed name as an account there (`TRUST_NAMES`). PortOS sets this from its loopback preload, only for the loopback-bound managed port; the PortOS proxy admits only you, and federated visitors always join as guests, which it never applies to. Your name from **World Design** is your stable Eidoverse identity: the Eidoverse page joins with it as both name and account. Whenever the resident's presence opens as an owner, it grants that identity **Owner** too, after reading its actor id through a spectator join that never takes over your open world tab. A guest identity is never granted. Set `TRUST_NAMES` yourself in the runtime's `.env.portos` to override this.

If the world exists but the resident is not an owner (for example one you founded in the browser), PortOS grants the resident **Owner** as your name account, after Eidoverse reports that account as an owner. It first looks as a silent spectator and grants only when you are not in the world and don't join within a few seconds, because joining as your account would take over your open world tab. Eidoverse records the grant as yours.

For a custom endpoint, use your runtime's operator enrollment process instead. Set `PORTOS_EIDOVERSE_AGENT_TOKEN` in the PortOS server environment to that enrollment's token. When the sequencer also requires a join token, configure `PORTOS_EIDOVERSE_JOIN_TOKEN` there. Both settings are server-only. For the default managed loopback runtime, PortOS also reads these keys directly from the private install-root `.env`, so it can use a newly provisioned credential without a restart. An explicitly configured WebSocket endpoint requires exported credentials; it never receives the default local file's credential. Use the loopback sequencer or a private TLS endpoint. The agent credential selects the v4 connection. Older supported runtimes use the legacy connection without these settings.

If a projection finds no resident or no Owner grant, PortOS runs the automatic setup and retries the projection once. If setup can't finish yet, **System Tasks** shows a configuration block and **Review Hub** shows how to fix it. The scheduler retries at its next normal slot. Only a successful projection clears the incident. Startup itself issues no credentials; the next projection (opening the Eidoverse page, or the schedule) triggers enrollment.

CoS presence, chat and **Refresh World** all use the resident's Owner grant. PortOS checks the role for the enrolled opaque identity. If you revoke it in Eidoverse, PortOS grants it again only after its server restarts. The v4 connection keeps your own identity and world ownership in place.

If the world was translated, Refresh World reads the translated objects and checks the author's opaque identity before adopting PortOS-managed entities. Bind a carried agent identity to its enrollment using the runtime's operator workflow if the translation left it unbound. After a connection interruption, the next refresh reads the latest world before issuing writes. New managed objects carry a stable projection key in the same transaction as creation. This lets refresh recognize a create whose acknowledgement was lost. Refresh uses the existing v4 world and never runs the translator.

The disposable-world regression uses [the synthetic legacy log](../../server/test/fixtures/eidoverse-v4-portos-world.jsonl). Copy it as `log.jsonl` under `portos-fixture` in a fresh Worlds data directory. Translate that copy with the [pinned runtime's operator procedure](https://github.com/atomantic/eidoverse-worlds/blob/b15fb45971f99706d8a2ea9ebd35427144549f01/docs/operator/TRANSLATING-OLD-WORLDS.md). Start that runtime on a separate loopback port with a scratch token registry containing enrollments named `fixture-cos` and `fixture-ungranted`. Set `PORTOS_EIDOVERSE_TEST_WS_URL`, `PORTOS_EIDOVERSE_TEST_HTTP_ORIGIN`, `PORTOS_EIDOVERSE_TEST_AGENT_TOKEN`, and `PORTOS_EIDOVERSE_TEST_UNGRANTED_TOKEN` for the disposable endpoint, then run `npm test --prefix server -- services/eidoverse/eidoverseWorld.runtime.test.js -t 'translated v4'`.

## Federated guest travel

Use the **Federation Terminal** or a destination button. Both owned installs need guest-capable runtimes and the receiving host's resident presence enabled. The source operator presence leaves before the destination opens. The resident stays home.

A time-limited guest ticket grants access to the destination guest renderer. It carries no PortOS API, construction or host authority. Ending a visit, expiry or losing the peer closes its sockets. Guest chat stays bounded to the live visit. The Mind needs its separate default-off travel grant, and local world writes have their own grant. See [guest chat](../decisions/2026-09-05-eidoverse-guest-chat.md) and [peer administration](./peer-administration.md).

## Foundations and controllers

Review local authored foundations before promoting a shared baseline. Promotion requires resilience evidence. Publishing makes the approved package available to eligible peers. Withdraw it before deleting the owned foundation. Inherited packages keep their original provenance and stay separate from local foundations. See [federated foundations](../decisions/2026-09-18-federated-eidoverse-foundations.md).

Controllers run shipped deterministic definitions. Explicitly opt in to world delivery if wanted. Check controller status after failures or configuration changes. See [Eidoverse Video](../EIDOVERSE_VIDEO.md) for capture and replay.

When the world-save check blocks an update, **Resolve with agent** can prepare and validate an upgrade on a private scratch copy. It does not move live saves, assign ownership, or bypass the check. System task incidents offer the same handoff in Review Hub and System Tasks when built-in recovery cannot complete.
