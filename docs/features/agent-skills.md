# Agent skills

Open **Settings → Prompts → Agent Skills** (`/prompts/agent-skills`) to find, read and maintain skills available to PortOS agents. Skills use the [Agent Skills](https://agentskills.io) directory format. Put a `SKILL.md` with a short name and description in a directory under `data/skills/`. Keep lengthy references, templates, scripts and examples in the corresponding support subdirectories so agents can request them only when needed.

## Discovery and editing

- A managed app's repository skills participate when **Discover repo skills for agents** is enabled in its Workflow settings. The registry also reads local, shipped and explicitly configured external skills.
- Precedence is project, local, shipped, then external. A higher tier shadows a lower tier. If a name is ambiguous within a tier, use its full ID, such as `local:writing/notes`.
- Platform filters hide inapplicable skills. Project and external skills pass a deterministic scan of their instructions and supporting text. Quarantined entries show reasons in the registry and cannot be loaded.
- Edit local skills from the tab. Agent writes require the separate default-off **Allow mind to author procedural skills** grant and apply only to the local tier. **Lock** protects a local skill from agent edits. The operator can still edit it.

## Teach from a CoS run

Open the details of a completed local run with an app and select **Teach skill**. Select transcript passages to reference or enter a reusable correction. **Create draft** opens an editable `SKILL.md` with the run's app and a task trigger phrase. PortOS removes recognizable credentials and tool output from selected references and omits references flagged by the instruction scanner. Selected references stay in the editor. The procedure starts from your correction or a template for you to fill in.

Use **Preview applicability** to check a matching task, a non-matching task, and the matching task in another app. **Save & enable** validates the edited skill again, records the revision in local **History**, and enables it for future runs. Roll back the creation from **History** to remove the enabled skill. If the skill has changed since you enabled it, roll back later revisions first.

`appIds` limits the skill to the listed apps. `matchKeywords` lists literal trigger phrases and `excludeKeywords` takes precedence over a trigger. Phrase checks ignore case and whitespace differences. An empty or omitted list adds no restriction. CoS API briefings include applicable skills, and CLI/TUI briefings add applicable app-scoped skills through the PortOS API. Claim and public-review briefings omit the registry index.

## Curator and history

**Pin** protects a skill from automated archiving and deletion. **Let curator manage** opts a local skill into age-based review. In the curator panel, inspect view and agent-use counts, set thresholds, and **Preview pass** before choosing **Run now** or enabling the scheduled Skill Curator job. The default thresholds mark managed idle skills stale after 14 days and archive after 30. Skills referenced by jobs, locked skills and pinned skills are skipped.

Use **Restore** to recover an archive if its local name and path are free. The **History** drawer shows local changes and can roll back an individual edit while available in the bounded history. If usage is unavailable, repair the usage record before trying protected writes.
