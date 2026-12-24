# Versioning & Release Process

PortOS uses semantic versioning. Bump the major version for breaking changes, the
minor version for new features, or the patch version for fixes. Only an authorized
`/do:release` updates the version in the root `package.json`.

## What counts as breaking

A change is breaking when an install that updates loses something it had:
a removed feature, page, integration, API route, feature flag, setting or
environment variable; data deleted or left unreadable by a migration; or a
stored format an older release can no longer read. Retiring a feature follows
[the feature removal checklist](FEATURE_REMOVAL.md).

Mark every breaking commit and its PR title with `!` (`feat!: …`) and a
`BREAKING CHANGE:` footer stating what is removed, what happens to existing
data on upgrade, and how to keep the old behavior. `/do:release` takes the
highest level it finds, so one marked commit makes the release major.
Automatic updates never install a major release or a marked commit; the user
reads the notes on the Update tab and updates by hand ([self-update](SELF_UPDATE.md#automatic-updates-unattended-idle-gated)).

## Workflow

### Regular Development

Cut a feature branch from `origin/main` and open a PR into `main`. Commit
messages supply the release notes. Every push needs
[pregate](internal/PREGATE.md), also after a rebase.
[Hosted CI](internal/GITHUB_ACTIONS.md) selects checks from the PR diff.

### Creating a Release

Follow this procedure when running `/do:release` for PortOS.

1. Check for another release owner, an open PR titled `Release v…`, and an
   unfinished [Release workflow](../.github/workflows/release.yml). Fetch
   `origin/main` and verify the previous stable GitHub Release and its tag.
   If the version on `main` is ahead of the latest published version, find the
   pending or failed Release run for that version and resume publication
   there; if no push run exists or the run has expired, manually dispatch
   `Release` on `main` (`gh workflow run release.yml --ref main`) to publish
   through CI. Check that the proposed next tag is unused once you choose a
   version.
2. Confirm at least two substantive user-visible changes since the last
   published tag. Choose the version from the commit markers: when
   `git log -E --grep='^BREAKING[ -]CHANGE:' --grep='^[a-z]+(\([^)]*\))?!:' <tag>..origin/main`
   lists anything, the release is major. A footer counts only at the start of
   a line, as the automatic-update gate reads it; prose that mentions the
   marker does not. A scheduled release uses its assigned
   PR worktree and branch.
   For a manual release, create a dedicated worktree on a new `version-bump/vX.Y.Z`
   branch from `origin/main`. Update the root package version and the matching
   entries in tracked lockfiles when present. Overwrite
   `.changelog/RELEASE.md` using commits since the last published tag. Follow
   the [release notes guide](../.changelog/README.md). Use an exact first heading of
   `# Release vX.Y.Z - <Name>` and keep the notes under 100 KB. A major
   release follows the [breaking-release notes rules](../.changelog/README.md#major-releases).
3. Review the preparation and any fixes added by this run. Run the ordinary
   `npm run pregate` for local validation, then push and open a single PR
   into `main` titled `Release vX.Y.Z - <Name>`. Use the repository's normal
   review policy. The root version change enables full hosted CI, including
   full browser and native coverage. Wait for both **CI Gate** and
   **Full CI Gate** on the current PR head before merging. Resolve actual
   conflicts and enforced freshness requirements and wait for CI on the new
   head. Check the notes against the final release range if the base changed.
   Pin the merge with `--match-head-commit` and verify GitHub reports `MERGED`.
4. Find the Release workflow run for the PR's merge commit. The workflow
   reuses full CI when it finds a green gate for the same tree. Otherwise it
   runs full CI before publishing. Verify that the tag points to the merge
   commit and the stable GitHub Release has the expected title, notes,
   attached `portos-vX.Y.Z.tar.gz` and `SHA256SUMS` assets, and SLSA build
   provenance attestation.
   Report the PR, tag, Release URL and workflow result. The merged PR
   completes code delivery. If publication failed, report the workflow run
   ID and rerun that workflow to publish the same version. If no push-triggered
   Release run exists (for example, when a run was skipped or follow-up commits
   landed on `main`) or the previous run has expired, dispatch `Release`
   manually on `main` (`gh workflow run release.yml --ref main` or via the
   Actions UI). Manual dispatch fails closed on non-`main` refs, validates the
   committed `package.json` version, reuses or runs full CI, verifies the tag,
   and skips publication only if that version is already published on the
   current `main` commit (dispatching an already-published version after
   unrelated commits land on `main` fails closed on the exact-tag target
   check).
5. Retire the release PR worktree through the
   [normal merged-checkout procedure](../.agents/skills/portos-ship/SKILL.md#merge-and-teardown).
   The [quality snapshot](../.agents/skills/portos-ship/SKILL.md#branches-and-releases)
   is a separate development update after publication.

A release update installs the commit the latest published GitHub Release tags.
Other updates follow `main`
([which commit an update installs](SELF_UPDATE.md#which-commit-an-update-installs)).

## Verifying a Release

Every stable GitHub Release published by `.github/workflows/release.yml`
attaches two assets built directly from the verified release commit:

- `portos-vX.Y.Z.tar.gz` — deterministic source archive created from the
  tagged release commit.
- `SHA256SUMS` — SHA-256 digest manifest for `portos-vX.Y.Z.tar.gz`.

Both files are attested with a GitHub SLSA build provenance attestation before
the GitHub Release is published.

To download and verify a release locally:

```bash
# Download the release archive and checksum manifest
gh release download vX.Y.Z --repo atomantic/PortOS \
  --pattern 'portos-vX.Y.Z.tar.gz' \
  --pattern 'SHA256SUMS'

# Verify the SHA-256 checksum (use `shasum -a 256 -c SHA256SUMS` on macOS)
sha256sum -c SHA256SUMS

# Verify the SLSA build provenance attestations
gh attestation verify portos-vX.Y.Z.tar.gz --repo atomantic/PortOS
gh attestation verify SHA256SUMS --repo atomantic/PortOS
```

## Recovering from a Failed Release Upload

When `gh release create` uploads assets, GitHub creates an unpublished draft
release, uploads each asset, and then publishes the release. If asset upload
fails partway through, that unpublished draft remains on GitHub and rerunning
`.github/workflows/release.yml` fails closed with
`vX.Y.Z already has a release that is not stable and published`.

Never delete, overwrite, or retarget a published release or an existing git
tag. Only remove an unpublished workflow-owned draft after verifying its exact
state:

1. **Inspect all releases matching `vX.Y.Z` (read-only)** and confirm whether a
   git tag already exists:

   ```bash
   gh api --paginate repos/atomantic/PortOS/releases \
     --jq '.[] | select(.tag_name == "vX.Y.Z") | {id, tag_name, draft, prerelease, target_commitish, published_at, author: .author.login}'

   # Check whether the tag already exists (do not delete or retarget it;
   # only treat an explicit HTTP 404 as tag absence, never other gh errors)
   if tag_resp=$(gh api -i repos/atomantic/PortOS/git/ref/tags/vX.Y.Z 2>&1); then
     printf '%s\n' "$tag_resp"
   elif printf '%s\n' "$tag_resp" | grep -Eq '^HTTP/[0-9.]+ 404([[:space:]]|$)'; then
     echo "Tag does not exist (HTTP 404)"
   else
     printf 'Error checking tag ref (do not assume absent):\n%s\n' "$tag_resp" >&2
   fi
   ```

   **Stop immediately** if any of the following is true:
   - Either inspection command fails or returns an unreadable response (never
     infer that a tag or release is absent on an error).
   - `draft` is not `true`, or `prerelease` is not `false`, or `published_at` is
     non-null (the release is already published or is a prerelease).
   - `author` is not `github-actions[bot]`.
   - `target_commitish` does not match the exact verified release merge commit
     SHA on `main`.

2. **Delete only that verified draft by its numeric release ID** (this endpoint
   removes the draft object only and never deletes or modifies git tags):

   ```bash
   gh api --method DELETE repos/atomantic/PortOS/releases/<DRAFT_RELEASE_ID>
   ```

3. **Rerun the original failed Release workflow run** (or manually dispatch
   `gh workflow run release.yml --ref main` only while `main` is still at that
   exact release commit). The workflow will re-verify the commit, rebuild the
   deterministic archive and `SHA256SUMS`, attest build provenance, and publish
   `vX.Y.Z`.

## CI Skip

Keep `[skip ci]` out of version-bump commits so their CI and Release workflows
can run. If a version bump was pushed with `[skip ci]` and skipped automatic
publication, manually dispatch `Release` on `main` to run full CI and publish
the version.
