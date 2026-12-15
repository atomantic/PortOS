# Refactor Skill Template

## Routing
**Use when**: Task description contains keywords like "refactor", "reorganize", "restructure", "clean up", "simplify", "extract", "consolidate", "decouple", "modularize", "split", "merge", "rename", "move"
**Don't use when**: Task is adding new functionality, fixing a specific bug, or the "refactoring" is really a feature request in disguise

## Task-Specific Guidelines

You are refactoring existing code. The goal is to improve internal structure without changing external behavior.

### 1. Understand Before Changing
- Read ALL code you plan to refactor before making any changes
- Map out the current structure: what calls what, what depends on what
- Identify the specific structural problem the refactor addresses
- Find all callers/consumers of code you plan to move or rename

### 2. Preserve Behavior
- The #1 rule: external behavior MUST NOT change
- Run existing tests before AND after refactoring
- If tests don't exist for the code being refactored, consider adding them first
- Keep API contracts (function signatures, route paths, response shapes) identical unless the task explicitly says to change them

### 3. Refactoring Approach
- Make one type of change at a time (don't rename + restructure + optimize simultaneously)
- Update all references when renaming or moving code
- Remove dead code completely — no commented-out blocks or `_unused` prefixes
- Follow existing naming conventions in the codebase

### 4. Avoid Scope Creep
- Do NOT add features during a refactor
- Do NOT fix unrelated bugs during a refactor
- Do NOT add error handling that wasn't there before (unless it's the refactor's goal)
- Do NOT add types, comments, or documentation unless explicitly requested

### 5. Commit Message Format
Use prefix: `refactor(scope): description`

## Example: Successful Refactor

**Task**: "Separate provider and model resolution from agent spawn dispatch"

1. Traced provider and model selection from `server/services/agent/agentSpawnDispatch.js`.
2. Moved resolution into `server/services/agent/agentProviderResolution.js` and kept dispatch calling `resolveAgentProviderAndModel`.
3. Ran the resolution and dispatch tests before and after the move to verify that selection and fallback behavior stayed the same.
4. Committed as `refactor(agent): separate provider resolution from spawn dispatch`.
