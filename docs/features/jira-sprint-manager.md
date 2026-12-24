# JIRA Sprint Manager

A scheduled task that reviews your tickets in an app's current sprint and then implements the best one. It runs only for apps with JIRA turned on, and it starts on demand until you choose a schedule.

## Set it up

1. In **Dev Tools → JIRA**, add your JIRA instance. If the page is missing from the menu, turn on JIRA in **Settings → Features**.
2. Open the app under **Apps**, then its **JIRA** tab. Turn the integration on and choose the instance, project and board.
3. In **Chief of Staff → Schedule**, open JIRA Sprint Manager. Press Run, or choose a schedule. The task prompt is under **Prompt & dependencies**.

## What a run does

1. **Triage.** It reads the tickets assigned to you in the current sprint. A ticket that needs clarification or is blocked becomes a Review Hub to-do with the questions or the blocker.
2. **Implement.** It takes the highest-priority ticket that is ready and well defined, works in its own worktree and opens a pull request or merge request. The ticket moves to **In Review** and gets a comment with the link. With no ready ticket, this step is skipped.
3. **Report.** It summarizes the triage and the work.

You merge the request yourself: PortOS leaves it open.

The endpoints the task uses are in the [API Explorer](../API.md). See [Chief of Staff](./chief-of-staff.md) for how scheduled tasks run.
