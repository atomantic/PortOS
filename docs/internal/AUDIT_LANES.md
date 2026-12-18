# Audit lane internals

Implementation map for [self-improvement audits](../features/self-improvement-audits.md).

- `server/lib/auditCatalog.js` defines what each lane is and how it files.
- `server/services/taskScheduleRegistry.js` holds cadence and posture.
- `server/services/taskPromptDefaults/prompts.js` holds the mission bodies.
- The `{modeInstructions}` banners own the rules every lane shares, including `AUDIT_REDACTION_RULE`; `auditCatalog.test.js` fails on a mission body that restates them.
- `DO_BETTER_SCOPE_COVERAGE` maps the bundled slashdo audit scopes to PortOS scheduled domains. Its tests verify that every bundled scope has an owner.
- The dependency-freedom removal bar is `taskMetadata.depfreeMode`, rendered at `{depfreeMode}`. `DEPFREE_MODES` in `server/lib/auditCatalog.js` is the vocabulary, beside the block text in `applyDepfreeMode`; `server/lib/cos/cosValidation.js` re-exports it.
