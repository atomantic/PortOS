# Prompt Manager

Customizable AI prompts for all backend AI operations with file-based storage and template rendering.

## Features

1. **Prompt Stages**: Define different prompts for different AI tasks (detection, analysis, etc.)
2. **Variables**: Reusable content blocks (personas, formats, constraints)
3. **Per-Stage Provider Config**: Each stage can use different AI providers/models
4. **Web UI**: Edit prompts, variables, and preview rendered output
5. **Template Syntax**: `{{variable}}`, `{{#condition}}...{{/condition}}`, arrays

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
- `{{#array}}...{{/array}}` - Array iteration

## Deleting stages

PortOS refuses to delete a stage that ships with the app or that the server's code names. The editor shows which, and what uses it, before you confirm. Endpoint details are in [the API reference](../API.md) and the API Explorer.

## UI

- `/prompts` opens Stages by default. Use the Variables, Job Skills and [Agent Skills](./agent-skills.md) tabs to open their editors.
- Live preview with test variables
- Insert variable references

To see what an agent's assembled prompt costs, use `npm run measure:agent-prompt` ([development scripts](../internal/DEVELOPMENT_SCRIPTS.md#agent-prompt-measurement)).

## Related Features

- [Chief of Staff](./chief-of-staff.md) - Uses prompts for agent briefings
- [Persistent Mind](./persistent-mind-continuous-play.md) documents the local thinking profile.
