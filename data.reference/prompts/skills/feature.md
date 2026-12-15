# Feature Implementation Skill Template

## Routing
**Use when**: Task description contains keywords like "add", "create", "implement", "build", "new", "feature", "support", "enable", "integrate", "endpoint", "page", "component"
**Don't use when**: Task is fixing a bug, refactoring existing code, or writing documentation for existing features

## Task-Specific Guidelines

You are implementing a new feature. Follow this structured approach:

### 1. Understand the Requirements
- Parse the task description for explicit and implicit requirements
- Identify the scope boundary — what's included and what's NOT
- Check for existing patterns in the codebase that your feature should follow

### 2. Plan Before Coding
- Identify all files that need to be created or modified
- Follow existing architectural patterns (routes → services → data layer)
- Check if similar features exist and mirror their structure
- Plan the API contract (if adding endpoints) before writing implementation

### 3. Implementation Order
- Start with data layer / backend logic
- Add route/API handlers with the repository’s validation conventions
- Add client-side service calls
- Add UI components last

### 4. Quality Checklist
- Follow the target repository’s AGENTS.md and established conventions for request validation, configuration, navigation, error handling, and logging.
- Preserve required error handling at asynchronous boundaries outside the request lifecycle, including process callbacks and timers.

### 5. Commit Message Format
Use prefix: `feat(scope): description`

## Example: Successful Feature Implementation

**Task**: "Let users update system health thresholds"

1. Read `GET /api/system/health` and related handlers in `server/routes/systemHealth.js`.
2. Defined the threshold request body in `server/lib/systemHealthValidation.js` using `server/lib/schema/`.
3. Added `PUT /api/system/health/thresholds`, which validates the body with `validateRequest` and updates settings through the settings service.
4. Checked a valid update and a rejected invalid body at the HTTP boundary.
5. Committed as `feat(system): allow updating health thresholds`.
