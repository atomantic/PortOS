# Versioning & Release Process

PortOS uses semantic versioning. Bump the major version for breaking changes, the
minor version for new features, or the patch version for fixes. Only an authorized
`/do:release` updates the version in the root `package.json`.

## Workflow

### Regular Development

Cut a feature branch from `origin/main` and open a PR into `main`. Commit
messages supply the release notes. Run `npm run pregate` before every push and
again after rebasing. [Hosted CI](GITHUB_ACTIONS.md) selects checks from the
PR diff.

### Creating a Release

Follow this procedure when running `/do:release` for PortOS.

1. Check for another release owner, an open PR titled `Release v…`, and an
   unfinished [Release workflow](../.github/workflows/release.yml). Fetch
   `origin/main` and verify the previous stable GitHub Release and its tag.
   If the version on `main` is ahead of the latest published version, find the
   pending or failed Release run for that version and resume publication
   there. Check that the proposed next tag is unused once you choose a version.
2. Confirm at least two substantive user-visible changes since the last
   published tag. A scheduled release uses its assigned PR worktree and branch.
   For a manual release, create a dedicated worktree on a new `version-bump/vX.Y.Z`
   branch from `origin/main`. Update the root package version and the matching
   entries in tracked lockfiles when present. Overwrite
   `.changelog/RELEASE.md` using commits since the last published tag. Follow
   the [release notes guide](../.changelog/README.md). Use an exact first heading of
   `# Release vX.Y.Z - <Name>` and keep the notes under 100 KB.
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
   commit and the stable GitHub Release has the expected title and notes.
   Report the PR, tag, Release URL and workflow result. The merged PR
   completes code delivery. If publication failed, report the workflow run
   ID and rerun that workflow to publish the same version.
5. Retire the release PR worktree through the
   [normal merged-checkout procedure](../.claude/skills/portos-ship/SKILL.md#merge-and-teardown).
   The [quality snapshot](../.claude/skills/portos-ship/SKILL.md#branches-and-releases)
   is a separate development update after publication.

Installs update from `main`. The release channel uses the latest published
GitHub Release to decide when to offer the update.

For a release registered before the switch to publishing from `main`, use
the original run's saved instructions and the
[historical synchronization recovery procedure](../.claude/skills/portos-ship/release-operations.md).

## CI Skip

Keep `[skip ci]` out of version-bump commits so their CI and Release workflows
can run.
