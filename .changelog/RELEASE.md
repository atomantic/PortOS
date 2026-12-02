# Release v2.137.0 - Steady Kestrel

Released: 2026-12-02

## Highlights

- Run repository maintenance on demand for a managed project through Chief of Staff.
- See current information again after reconnecting and retry failed reads in Runs and Morse progress.

## Changed

- PortOS releases now use a version-bump pull request into the default branch and publish the exact merged commit.
- Main branch CI retries a failed run before opening an alert.
- Pregate lists the files that changed during validation.
- Screen readers can announce labels and values for progress meters across the dashboard, media tools, and training views.

## Fixed

- Actions now shows pending items that were saved to the queue.
- Live views reconcile their state after the connection returns.
- Tabs stay left-aligned when they overflow, with scroll controls at the end of the row.
- Persistent Mind explains which provider routes support Development Maintainer and wraps long model and provider names in the sidebar.

## Full Changelog

[Compare v2.136.0 and v2.137.0](https://github.com/atomantic/PortOS/compare/v2.136.0...v2.137.0)
