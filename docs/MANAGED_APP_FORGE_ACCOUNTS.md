# Managed apps under a second GitHub account

One PortOS install commonly manages repositories belonging to more than one
GitHub identity — a personal account, a bot account, a client's organization.
CoS agents have to push, open pull requests, and author commits as whichever
account owns the repo they are working in, not as whoever owns the machine.

Two independent things make that work, and they fail in different ways.

## 1. The remote's host must resolve to GitHub

The usual way to key a checkout to a non-default SSH identity is a `Host` alias:

```sshconfig
# ~/.ssh/config
Host github-acme
  HostName github.com
  IdentityFile ~/.ssh/id_acme
```

```bash
git clone git@github-acme:acme/widget.git
```

Git and `ssh` resolve `github-acme` transparently, so the checkout works — but a
program reading the remote sees the literal string `github-acme`. PortOS now
resolves these aliases through `~/.ssh/config` wherever it parses a remote host
(`server/lib/sshHostAlias.js`), the same thing `gh` does before it picks an API
host. Without it, an aliased repo hits three separate failures at once:

- **CoS holds every change-request task.** The forge spawn gate probes the repo's
  host for reachability; an alias is not a resolvable API host, so it reports
  `unreachable` and holds the task — for an hour — before letting it fail.
  The symptom is `⏸️ Holding task … — github-acme is unreachable`.
- **The work tracker falls back to PLAN.md.** `auto` classifies a repo from its
  origin host, and an unrecognized host is not GitHub, so the app's issues are
  invisible to `claim-issue` and to the task data inputs.
- **Account probes target the wrong host.** Account discovery and token lookup
  must use the resolved GitHub host, including Enterprise hosts. A token stored
  for the alias or another host cannot satisfy the app's account pin.

Only literal `Host` → `HostName` pairs are honored. `Match` blocks, `Include`
directives, wildcard patterns, and `%h`-style `HostName` tokens are left alone:
each can make resolution depend on the user, the network, or another file, and a
repo's forge identity must not change with the network the machine is on. An
unresolved host passes through untouched.

## 2. The app must name the account to run as

Set **GitHub Account** on the app (Apps → edit → Workflow), or `forgeAccount` in
the app record. It takes a `gh` login you are already authenticated as. Add one from
**GitHub › Accounts** (or **Add GitHub account** in the account menu on the
Repositories tab, for github.com), which signs `gh` in on that host with a
one-time code. **Switch GitHub account** lists the logins `gh` holds and makes one
active: the account menu has it for github.com, and for any host it appears beside
a refused token refresh and on a **GitHub › Accounts** entry marked **Other login
active**. If the GitHub CLI is missing, install it from **Settings › Software**.

When set, PortOS resolves that account on the repository's host for every agent it
launches against the app's repo (and every worktree of it), and for PortOS-owned
`gh` probes against that repo (the claim-issue work detector, scheduled-task
issue preloads and the final check when a GitHub picker reports an exhausted
queue):

| | |
|---|---|
| `GH_HOST` | the normalized repository host; `ssh.github.com` maps to `github.com` |
| `GH_TOKEN` | the selected account's token on `github.com` and Enterprise Cloud hosts under `*.ghe.com` |
| `GH_ENTERPRISE_TOKEN` | the selected account's token on GitHub Enterprise Server hosts |
| `GIT_AUTHOR_*` / `GIT_COMMITTER_*` | Public GitHub uses `<id>+<login>@users.noreply.github.com`; Enterprise uses the authenticated user's API-returned email, when available |

Account probes clear all four ambient GitHub token variables before reading the
host's keyring. The execution environment carries only the selected host's token
family. An Enterprise account whose API exposes no email keeps the existing Git
identity; PortOS does not invent a public GitHub noreply address for it. Git's SSH
transport still uses the SSH identity configured for the remote.

Without the probe pin, those checks inherit the install's ambient `GH_TOKEN` or
active `gh` user, so a private repo under another logged-in account fails the
detector as a transient forge error and never dispatches an agent.

When the account exposes a usable commit identity, PortOS applies it alongside
the credential so commits are attributed to the selected account.

The identity arrives as environment variables on the agent process rather than as
`git config`, so PortOS never mutates a repository it does not own, and the
override lives exactly as long as the run.

### When it is left blank

The account is inferred by matching the repo owner against your logged-in `gh`
accounts on that host. When no account/token can be resolved, unpinned repositories
retain their ambient authentication. Owner matching **does not override commit
identity**. That inference is correct whenever the owner's login *is* the
account that should push — so most personal repos need no configuration at all.
Set the field when it is not: an organization repo, a bot account, or any repo
whose owner login differs from the account you push with.

### When the selected account is unavailable

An explicit pin never falls back to another account or host. If `gh` cannot
return that account's token on the repository host, PortOS refuses the agent
launch or forge operation with `409 FORGE_ACCOUNT_UNAVAILABLE`. A missing repository
path or origin also refuses an explicit pin. A timed-out spawn lookup refuses
with `503 FORGE_AUTH_TIMEOUT` when a pin exists or the lookup has not yet established
whether one exists.

Sign in as the selected account on that host from **GitHub › Accounts**. Scope
refresh uses the same host and expected account; because `gh auth refresh`
refreshes only the active account, PortOS asks you to switch to the selected
account first when necessary, with **Switch GitHub account** beside the message.

## Contributing from a managed fork

Keep the managed checkout pointed at the writable fork. In **Apps → Edit →
Workflow**, set **Contribution workflow** to **Contribute to upstream from a
fork**. The Git tab identifies the fork, canonical upstream and contribution
base. This is an explicit opt-in; PortOS refuses if GitHub cannot verify the
fork relationship, repository identities, authenticated push access or branch.
While this workflow is on, agents run the app's installs and tests in Docker unless
you choose otherwise ([sandboxed apps](CONTAINMENT.md#sandboxed-managed-apps)).

The runtime checkout (including a fork-specific deployment branch) is separate
from contribution work. Issue reads, plans and claims use the canonical upstream;
PortOS announces an upstream issue claim with a verified comment from the configured
forge account, not an upstream label or assignment. It updates its own comment when
it submits a pull request or stops work, leaving the history on the issue.
a contribution worktree starts from the freshly fetched upstream default branch,
not from the runtime branch. PortOS pushes a feature branch only to the fork and
opens the contribution against upstream. The contribution is handed off to the
maintainer with its PR open. It never auto-merges or pushes upstream, including
when the app's saved ordinary PR-completion settings call for merging.

### Safety check before agents run

The upstream repository, its issues and its comments are written by other people,
and agents run there without asking for permission. PortOS checks them first:

- **Repository:** PortOS reads the exact commit the agent starts from, without
  installing or running anything. It looks for install scripts that download or
  run hidden code, redirected package registries, agent settings that start
  commands, hidden text, credential access and links that leave the repository.
  The local abuse guard also reads the agent instruction files.
- **Issue:** the title, body and every comment go through the abuse guard and the
  security model assessment.

The issue check also covers apps PortOS manages directly, for any issue that the
app's connected account did not file. See [below](#issues-other-people-file).

The repository is checked at each claim and at each agent launch, and the issue at
each claim, replan and launch. A finding stops the run until you allow it. Claiming
an issue yourself shows what was found with an **Allow and claim** button. The
app's **Issues** tab shows the repository's findings under **Repository safety
check**. Notes, such as an ordinary install script, never stop a run. Your decision
covers that exact content, so PortOS asks again only if it changes. Scheduled
claims move past a flagged issue to the next one.

The check is a screen, not proof that code is safe. It does not inspect published
dependencies, and a passing repository still runs its own install and test scripts
with the agent's access. See the
[security risk assessment](SECURITY_RISK_ASSESSMENT.md#existing-external-content-guard).

The app's **Pull requests → Upstream Contributions** section tracks requests
from this verified fork separately from requests targeting the fork itself.
Review and CI status are displayed without reading unrelated contributor
requests into the UI. Use **Follow up on fork** to queue an isolated update to
the exact existing contribution branch when feedback or failed checks appear.
PortOS revalidates the live request and current head before allowing work; the
follow-up must not create a duplicate request, overwrite the runtime branch or
force-push. The upstream maintainer remains responsible for merging.

A contribution awaiting review does not occupy a running agent slot. Do not use
the ordinary own-repository repair or merge workflow for an upstream
contribution. Switch back to **Own repository (origin)** for future fork-only
tasks when needed; this does not change the runtime checkout or the repository's
ordinary workflow preferences.

The current claim flow supports individually verified, non-epic issues, including
scheduled selection of one issue at a time. Swarm and epic decomposition are held
rather than applying upstream-maintainer mutations. An upstream claim does not
use a saved custom claim prompt: PortOS refuses the claim while one is set. The
agent gets a short built-in contribution prompt that covers only local work
(check the issue, implement, review, commit). A retained contribution's
claim branch is never reused for a different repository's issue with the same
number; such a collision is held for review instead of overwriting work.
When the agent finds that an issue should not be done (already fixed, invalid or
incompatible) and commits nothing, the run ends as **no action needed**. PortOS
releases its claim comment, changes nothing else upstream, and leaves that issue
out of scheduled claims while it keeps the finished agent (24 hours by default).
Quality checks started manually or by schedule also audit an isolated checkout
of the verified upstream default commit, not fork-only deployment changes. In
**File issues** mode, agents search and file against the upstream tracker and
verify finding links there; no branch is pushed and no PR is opened. In **Audit
and fix** mode, fixes are committed locally, tested and proposed through the
normal upstream contribution workflow; deferred findings use the upstream
tracker. A clean audit or one with only tracked findings does not manufacture a
PR. Upstream PRs stay open for maintainer review even when ordinary completion
settings request a merge. If the target cannot be verified, PortOS holds the
run rather than silently filing into the fork. Local quality assessments
describe the audited upstream checkout; no fork quality snapshot is published.

Ordinary auto-merge, PR review, release, quality snapshot publishing and branch/repository
reconcile maintenance are intentionally held while contribution mode is selected.
Explicit runtime updates and safe fork synchronization remain separate.

## Issues other people file

In every app with a GitHub or GitLab tracker, PortOS checks an issue before an
agent works on it unless the app's connected account filed it. The title, body and
every comment go through the abuse guard and the security model assessment. This
includes issues from collaborators and bots.

- **You claim or replan an issue:** a flagged issue opens a review with an **Allow
  and claim** button. Your decision covers that exact text. A replan works from the
  checked copy. For an epic, it reviews the breakdown in that copy and does not read
  the child issues. When you replan your own epic, the
  agent is told to read only the children you filed in full.
- **A schedule claims an issue:** PortOS moves past a flagged issue to the next one.
- **An agent picks its own GitHub issue,** as in a swarm: PortOS checks it before the
  agent can mark it claimed, and a flagged issue is passed over. By then the agent
  has read the issue, so claims that PortOS selects give the stronger check.

A GitLab issue that an agent picks itself is not checked. On a machine where the
Abuse Guard was never installed, only the built-in text rules run, and the log says
so. Install it in **Models → Abuse Guard** for the full check.

## Related

- [SELF_UPDATE.md](./SELF_UPDATE.md) — PortOS's own fork-aware update path
- `server/services/forgeAuth.js` — account/token/identity resolution
- `server/lib/sshHostAlias.js` — the ssh-alias resolver and what it declines to interpret
