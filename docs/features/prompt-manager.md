# Prompt Manager

Customizable AI prompts for all backend AI operations with file-based storage and template rendering.

## Features

1. **Prompt Stages**: Define different prompts for different AI tasks (detection, analysis, etc.)
2. **Variables**: Reusable content blocks (personas, formats, constraints)
3. **Per-Stage Provider Config**: Each stage can use different AI providers/models
4. **Web UI**: Edit prompt stages and reusable variables, and preview compiled output
5. **Template Syntax**: `{{variable}}`, `{{#condition}}...{{/condition}}`, `{{^condition}}...{{/condition}}`, arrays

## Directory Structure

PortOS seeds prompt files from [`data.reference/prompts/`](../../data.reference/prompts/).

```
./data/prompts/
├── stages/              # Individual prompt templates (.md files)
│   ├── brain-classifier.md
│   ├── catalog-extract.md
│   └── ...
├── variables.json       # Reusable prompt variables
└── stage-config.json    # Stage metadata and provider config
```

## Template Syntax

Templates use Mustache-like syntax:

- `{{variable}}` - Simple variable substitution
- `{{#condition}}...{{/condition}}` - Conditional blocks
- `{{^condition}}...{{/condition}}` - Inverted conditional blocks
- `{{#array}}...{{/array}}` - Array iteration

## Deleting stages

`DELETE /api/prompts/:stage` refuses to delete a stage that ships with the app or that the server's code names (`400 SYSTEM_STAGE_PROTECTED`) unless `?force=true` is passed. In the Prompt Manager UI, the confirmation dialog warns which features and source files reference the stage and force-deletes it if you confirm (which breaks the feature that calls it). Endpoint details are in [the API reference](../API.md) and the API Explorer.

## UI

- `/prompts` opens Stages by default. Use the Variables tab to open its editor.
- **Preview** compiles the selected stage's last saved template with its configured saved variables — save template edits first for them to appear in the preview. Pass `testData` to `POST /api/prompts/:stage/preview` when previewing with custom inputs.
- Edit `{{variable}}` references directly in the template editor; **Variables Used** displays the stage's configured variable keys.

To see what an agent's assembled prompt costs, use `npm run measure:agent-prompt` ([development scripts](../internal/DEVELOPMENT_SCRIPTS.md#agent-prompt-measurement)).

## Related Features

- [Chief of Staff](./chief-of-staff.md) - Uses prompts for agent briefings
- [Persistent Mind](./persistent-mind-continuous-play.md) documents the local thinking profile.
