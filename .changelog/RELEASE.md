# Release v2.141.0 - Handy Raccoon

Released: 2026-12-06

## Highlights

- **Guided setup.** Getting Started connects you to step-by-step guides for local models, Decision Classifiers, Persistent Mind, and scheduled tasks.
- **Software maintenance.** Settings → Software brings updates, live progress, and maintenance history together. You can opt in to selected background maintenance while PortOS is idle.

## Added

- Run safe updates in sequence, start Ollama and yt-dlp upgrades as background jobs, and see Homebrew problems and update history in Settings → Software.
- Compare models with *Last Light at Relay Nine*, a shared 50-second audiovisual brief in HTML Pages, or try the two-stage Director challenge with the same starting brief for each model.
- Claim or replan issues and review, resolve, or merge pull requests from the cross-app lists using the same controls as the individual app pages.
- See each turn’s runtime in the Mind turn activity report and whether Chief of Staff is using the recommended embedding model.
- Review proposed changes to required GitHub CI checks in Review Hub and apply them for an allowlisted repository after verifying the evidence.

## Changed

- Open or pin nested pages directly from the sidebar and the collapsed desktop flyout.
- Open origin and upstream repository pages directly from managed app repository cards.
- Load less code at startup and defer secondary views on heavier pages until you open them.
- Bound overlapping scheduled issue batches by available Chief of Staff capacity and back off when GitHub reports quota limits.
- Pause scheduled jobs that need setup, show the required action in System Tasks and Review Hub, and resume after setup is verified.

## Fixed

- Reconcile a clean PortOS checkout that is ahead of the running server and preserve browser sessions through routine updates.
- Show live software job status even when the inventory is shared from cache, and refresh the inventory after Homebrew changes.
- Coordinate software jobs around active work and prevent duplicate Homebrew upgrades in a selected batch.
- Restore the Pipeline Series page layout and open the correct series tools from Pipeline shortcuts.
- Keep streamed progress connected after a request is submitted and respond promptly when a fal media job is cancelled.
- Detect when a fork pull request has been superseded before starting a Resolve review.

## Full Changelog

[Compare v2.140.0 and v2.141.0](https://github.com/atomantic/PortOS/compare/v2.140.0...v2.141.0)
