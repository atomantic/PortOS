# Persistent Mind operating controls

Open **Chief of Staff → Mind** and review its **Context** tab. The default role, **Use my own instructions**, uses the operator's instructions. **Steward Eidoverse** can add a maturity-aware operating phase and a custom instruction block. Save first, then check **Effective context preview** under **Context → Inspect context** before you start the Mind. It shows the saved settings that the next wake will use. Saving a playbook does not start inference.

## Context and thinking presets

The grant **Allow mind to adjust local model context (numCtx)** under **Mind → Tools** lets the Mind change its context window inside a limit that PortOS works out from the machine's memory and GPU. The grant works only with a local API provider. Adjusting configuration is separate from starting a model turn.

Use the thinking profile to select the provider and model the Mind may use. Self-directed selection applies only within the enabled local thinking presets and their operator-configured limits. Review the current profile and recent activity to see the chosen route.

After a Mind Bundle import, the wake context shows which groups were applied and how many memories were imported. After a backup restore that touches CoS files or PostgreSQL, it shows the restored checkpoint.

## Task filing

Give the Mind only the task and managed-app grants you intend it to use. Review proposals or task records in CoS and investigate refusals through their recorded reasons. Its task authority and the general thinking route are independent.

## Creative play

**Chief of Staff → Mind → Wake inputs → Creative play** lets the Mind use a quiet wake for something of its own. It starts off and needs the **Create tasks** grant. A wake that offers it carries two starting points from your mood boards, ideas and unfinished work, what you like and avoid, what you last said about five sketches, a rating or a note, and the open questions about your taste. The Mind may then make one sketch, join an idea to a mood board, ask one question about your taste, or do nothing. Doing nothing is a good result.

- Sketches go to the Ideas feed (**Create → Creative Commissions**), where a like, a dislike or a note reaches the Mind on a later wake. A question waits on **Digital Twin → Taste**, where you answer it or choose **Do not ask again**. One you leave alone goes away after two weeks.
- Pictures and clips render on this machine only, behind every other render, and only while the local image or video rule under **Render providers** allows it. A text needs no render.
- **Times per day** (one to six) counts sketches and questions, a failed render included, so a restart does not reset it.
- A wake gets no offer when a message, a saved post that the Mind has the grants to act on or a failed scheduled job waits, when the GPU has work, or while three ideas from the Mind have no like, dislike or note. Saved posts that the Mind leaves waiting therefore hold it back too.

It adds no model call: the offer is part of a wake that runs anyway. The wake input lives in `server/services/persistent/persistentMindCreativePlay.js`.

## Tool-free model delegation

In **Chief of Staff → Mind → Tools**, configure approved API workers and a trusted API evaluator before enabling **Tool-free model delegation**. It starts disabled. The grant covers calls to those routes and sends the supplied context to those providers. The evaluator can consume paid quota.

The `sandbox.models` tool lists approved routes. `sandbox.delegate` takes the task, relevant context, and acceptance criteria as text. Workers and evaluators have no shell, filesystem, browser, or semantic tools. Supply the context needed to answer and keep credentials and private records out of it. Independently validate returned proposals before acting on them. An evaluator verdict records model assessment only.

## Persistent Mind phone calls

Configure one recipient in **Settings → Voice → FaceTime Audio** and attach the call host on that Mac. Verify the audio route with a test call. Turn on **Allow mind to call you on FaceTime Audio** under **Mind → Tools** only if you want the Mind to call that recipient. The grant starts off. The model supplies a reason and opening line. PortOS supplies the configured recipient.

Open Mind activity to see whether a call was placed or suppressed. A connected voice tab, quiet hours, an active call, the shared call budget or a missing call host can suppress it. The Mind receives a completed call's transcript on hangup. Critical-notification escalation uses its own opt-in setting and shares the call budget. See [Voice Mode](./voice.md) and [Chief of Staff](./chief-of-staff.md).

## Development maintainer

The maintainer role is opt-in per install. Preview it under
**Mind → Context → Role & playbook**, select the managed repositories and cadence, then grant only the required
tools for those apps. Any Mind provider can run the role; a local API model
keeps curation free, and the Mind never switches itself to a paid route.
Configure coding access separately. Check the effective context before
leaving it unattended. Role enablement itself grants no tools or inference
fallback. Local inference has no daily call or reserved-time cap. Per-turn
limits, request timeouts and context checks still apply. Remote inference still
uses the daily allowance and any separate paid escalation allowance. The config
stays local to this install.

For GitHub work, configure the managed app's **claim-issue** scheduled task
and the master Improve switch. Claims start from that schedule or from Run now;
the maintainer files issues and never starts a claim. Pauses, dependencies,
backoff and active claims still apply.

Scheduled maintainer wakes get an advisory shortlist from observed automation
failures, blocked work, software updates and a connected Eidoverse world. The Mind
can choose something else or wait; the shortlist does not grant tools. Its
activity records the checks, decision and verified outcome, not a second alert for
unchanged evidence. Eidoverse stewardship remains in scope when the relevant
tools and connection are available. Mind drops previously reported Nexus review
alerts from its working priorities when a fresh read confirms none are pending.
This does not modify Review Hub or erase history; a failed read is unverified.
Nexus still shows disk usage, but a high percentage alone does not raise an
alert when free space is known. At 85% used it needs 20 GiB or less free to warn;
at 95% used it needs 5 GiB or less free to show critical.

The [maintenance scan](development-watchdog.md)'s recovery follow-up count
measures distinct review follow-ups, investigations and recovery tasks in the
scoped CoS working set, including retained completions. The same task can appear in several receipts, including
after a refresh. The total describes the receipt's inventory and has no
daily target. The breakdown uses the originating scheduled job type when the
parent task is retained in the same app, and reports unknown otherwise.
The operator receipt contains up to 30 detail rows with available lineage.
An older baseline from the capped sample, which could include diagnostics
on the source task itself, is replaced by the first comparable measurement.

**Priority classifier → Local Classifier (compare only)** is an optional experiment. It sends
bounded status observations to an already-running Local Classifier sidecar and records
its suggestion or abstention alongside the wake. It does not start the Local Classifier, replace
the Mind's choice, or authorize an action.

## Provider usage on wake

Turn on the **Provider usage** switch under **Wake inputs** to give the selected model this instance’s last saved subscription readings and reset times. Update those readings on **Models → Usage**. Wakes never refresh a provider to collect this context. Readings are for planning, not permission to spend. In particular, a Grok Build CLI reading does not establish that a given video render will use the same included allowance rather than a separate or metered route.

Use **Check saved rule** to run a read-only preview against the Grok media executable, without a generation request. The example uses more than 50% normally, or at least 5% within 24 hours of the weekly reset. There is no automatic render action from this preview; it is not a grant.

### Review a proposed render

Mind can suggest an original image or short video in **Review Hub** without
running a provider. Grok defaults to this route unless you set it to allow unattended under **Render providers**. Mind can
also request review for another provider rather than using credits or quota
unattended. **Review render prompt** opens editable text in Media Gen; it never
starts a job. Review the text, select Grok or another provider, and click
**Generate** when you are ready. **Mark reviewed** clears the proposal without
rendering.
