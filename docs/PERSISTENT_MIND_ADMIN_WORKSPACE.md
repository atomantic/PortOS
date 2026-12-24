# Persistent Mind for instance administration

Treat Mind as a configurable workspace: what it is responsible for, how it
should work, what it can access, and what happened should be separate choices.
The owner should be able to explain a wake without reading its whole prompt.

## Workspace

- **Context → Role & playbook** starts with the operating choice. Use
  Development maintainer for scoped repository triage and schedule oversight,
  Operations briefing for a decision-focused report, or Continuous play for
  Eidoverse work. Instance operator prioritizes available evidence about
  agents, automations, managed software and Eidoverse; it does not enable the
  maintainer role, add new evidence or grant access. A playbook changes
  instructions, not authority.
- **Identity** owns the operator's instructions. **Inspect context** shows
  observed runtime state, context budget, exact input, and memory provenance.
  **Tools** is the separate permission boundary. **Journal** is history, not
  configuration.
- Mind keeps the latest 60 projected events in the recent window and normally
  waits for 24 older events before extracting journal entries and summarizing.
  While it waits, those events stay visible alongside the recent window.
  A requested summary, a tight prompt budget or 90% of a raw ledger segment
  since the last seal can trigger earlier compaction. If the summary call is
  denied, the journal remembers which events it already processed, even when
  it found no entries. A failed or deferred extraction keeps its range pending
  and retries it on a later wake, even after the summary has sealed past it.
  On a bounded local window, extraction runs in chunks that fit the prompt
  budget; an event too large for any chunk is counted and skipped, never
  truncated. Clearing history resets that progress.
- **Wake inputs** shows what each wake receives. Queued wake signals (such as
  saved X posts whose triage the Mind owns) list what is waiting, oldest
  first, and update live; each can be switched off or capped per wake, which
  only stops it reaching the prompt.
  [Creative play](features/persistent-mind-continuous-play.md#creative-play)
  is an offer for a quiet wake and is off until you turn it on. Below them is
  every other input a wake carries, with whether it is on and which control
  changes it. Signal providers live in `server/services/persistent/persistentMindWakeSignals.js`.
- In **Context → Role & playbook → Development maintainer**, choose **Select
  and allow all** to cover every available repository in the list. Uncheck
  any exceptions and choose **Save maintainer settings**. Saving adds missing
  app permissions for the remaining selection. It preserves existing grants,
  tool switches and the role's enabled state. Individual checkboxes only
  change maintenance scope. Repeat the shortcut to include new repositories.
- For app permissions alone, use **Tools → Managed app access → Allow all
  listed apps**. It takes effect immediately and includes task-only apps.
  Use the individual switches there to revoke access.
- To evaluate a maintainer, save the app scope while the role is off, review
  permissions in Tools, and choose **Rehearse maintenance**.
  This reads issues and pull requests in the saved scope without saving the
  result or running a model.
- Enable the role only when the owner wants Mind to check those repositories
  on its wakes. The role never starts issue claims.
  Saving a playbook is not the same as enabling the role or starting a wake.
  Task scheduling, branch reconciliation, credentials, and PR review and
  merge gates stay in the systems that already own them.

## Process saved X posts

Set an X account's **Likes & bookmarks → Triage** to **Persistent Mind** and
enable the **Saved X posts** wake input. Direct actions still require the
relevant Mind grants. Mind can choose to import visual references into an
existing mood board or use **X Inspiration**. A new import adds a notification
linking to the board. If account drafts and the Local render route are allowed,
Mind can queue an original image or short video. Completed renders go to
**Research** and to the ideas on **Create → Creative Commissions**. Provider permissions, paid
render review policy, and quote/content screening still apply.

Wakes no longer stop after a fixed number of semantic calls or tool rounds.
An exact repeated action is not executed again in the same wake. Mind stops
after consecutive rounds without a new successful action, rather than
repeatedly asking to wake itself for the same work. Operator budgets, context
limits, cancellation, and limits for actions such as task creation still apply.

## See a wake as it happens

Conversation groups each wake's activity separately from its reply. The
current wake opens automatically; collapse it to keep reading the conversation.
Earlier wakes start collapsed. The timeline records context preparation,
provider milestones, actions, and user-facing working notes as each round
finishes. It uses the same machine-local history after a refresh.

The API runner can signal when a provider's reasoning stream starts, and
other routes can still show the start, action events, and heartbeat even
when they supply no intermediate output. The indicator reports activity, not
private reasoning text. Working notes are the model's validated user-facing
summaries. No extra inference calls or prompts are added for the timeline.

When the profile or a thinking preset uses an interactive TUI provider, each
model call runs in a live terminal with that provider's own tools and
permission settings. The terminal appears above the composer while the call
runs, so you can watch it and type into it; **Full screen** opens the same
session in Shell.

## Teach from operator actions (next phase)

Use the existing machine-local operator-action ledger and typed task receipts.
Do not add click capture, record raw prompts, or put all admin history into
every wake. Learning and permission to execute are different operations.

1. The owner selects a few redacted examples from existing receipts, or
   presses **Teach this** on a completed action. Include action kind, scoped
   target, result and owner-chosen explanation. Keep unrelated data out.
2. Mind proposes a **draft rule**, not shell code or a general instruction
   to act as the owner. Show the examples, trigger, exact app/action scope,
   preconditions, evidence freshness, limits, and when the rule must abstain.
3. **Rehearse** against a saved snapshot and current state using the same
   deterministic checks that a real execution requires. Include both
   should-act and should-not-act cases, and show why each was skipped.
4. Let the owner choose **Recommend only** (default), **Approve each run**,
   or narrowly **Allow automatically** for supported typed actions. The last
   choice requires a separate explicit approval of the rule revision, app
   scope, and limits. A new rule, new target, changed behavior, compromised
   or missing authority, or unverified state cannot inherit the approval.
5. Keep the evidence and result machine-local. Show why the rule ran,
   which instruction revision applied, and how to pause or revoke it.
   A disabled or superseded rule cannot enqueue work.

Start with one high-signal recipe: **Branch hygiene review**. If the owner
repeatedly uses branch-reconcile, teach Mind when to recommend an existing
reconciliation pass. It should abstain for dirty worktrees, unmerged work,
active CoS or peer ownership, protected branches, or unknown state. Do not
start with automatic branch deletion or a generic browser replay.

Next candidates: suggest a retry or cadence review for repeated schedule
failures, and recommend a reviewer from an existing allowlist when verified
quota drops below the operator's threshold. Unknown or stale quota is an
abstention, not permission to switch accounts or spend money. Neither
candidate edits schedules or provider policy until a typed, scoped action
and its approval flow exist.
