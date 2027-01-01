# Brain

Open **Brain → Inbox** or use the dashboard's **Quick Capture** widget. Captured text can be classified into People, Projects, Ideas and Admin. Brain stores the capture even when classification is disabled or needs review.

## Classification and review

Choose an enabled provider and model under **Brain → Config**. A recognized destination at or above the confidence threshold (initially 0.6) can be filed automatically. **Needs Review** holds uncertain or unclassified captures. The local [decision classifier](../JEV_SETUP.md#integration-policy) gives a second opinion on the destination. By default it is only compared with the chat classifier and changes nothing. Set its mode to **Hold disputed captures for review** to also hold a capture when the two differ and the chat classifier's confidence is under 0.8. Use **Trust** to inspect classification results. The Brain autonomy setting can turn automatic classification off, or use dry run to suggest a destination without filing. The daily budget limits automatic actions. Manual retry stays available.

When the classifier sends a capture to **Needs Review**, one notification shows how many captures wait for your decision. It alerts for the first one, changes silently after that, and goes away with the last. Captures made with classification off do not count.

You can move a filed capture to another destination from the Inbox. Changes you made to the filed record go with it: a value the new destination has no field for is added as a line to its text, and the status starts over. The old record is archived. A bookmark the capture created is deleted after its title, description, note and tags are passed on.

## One question a day

The Brain asks at most one question a day, in the notification bell, on the dashboard and under **Brain → Question**. No model picks it: these kinds take turns, and in each the one that has waited longest comes first:

- An idea whose text matches a video or film: **Link** or **Not this**.
- An active project nobody has touched for 60 days: **Keep**, **Someday** or **Done**.
- An old idea that became nothing: **Develop as…** or **Drop**, which marks the note done and keeps it.
- A creative goal with a video finished since its last check-in: **Update progress**.
- An autobiography prompt, when that feature is on: **Write**.

**Not now** puts a question aside for four weeks, and nothing else is asked that day. An answer is written to the record itself, so an answered question does not return. Every answer except **Keep** offers **Undo**, and a dropped Catalog idea says so on its page, with **Reopen**. **Brain → Question** also lists every active project that has been quiet for 60 days, with the same answers.

## Capture a YouTube video

Paste a single video URL into **Quick Capture**. Open the advanced controls to choose artifacts, tags and a prompt for follow-up. Review captures in **Brain → YouTube**. Downloads and provider calls happen through user actions or configured jobs.

If the video is already in your links, that link keeps the title, description and type you gave it, and gets the new tags.

## Search an imported ChatGPT conversation

⌘K and the search box in **Brain → Memory** look through the whole text of each imported conversation, not only the beginning that its Memory entry holds. Type at least three characters. Every word must be in the conversation, and the last one can be unfinished. Punctuation separates words. A result opens the conversation at the first message with those words. ⌘K adds at most five conversations that matched only further down; the Memory list pages through all of them. No model is called.

PortOS indexes a conversation when you import it. After an update, or after you restore a backup, it indexes the archives it already has in the background, one at a time, so results can be incomplete until that finishes. The index stays on the machine that holds the archives. It does not sync to peers, and backups leave it out because PortOS rebuilds it from the archives. Deleting a conversation removes it from the index.

## Continue a story from an imported ChatGPT conversation

In **Brain → Memory**, turn on **Your writing** to list only the imported conversations in which you wrote a message of more than 200 words. Each one shows the length of your longest message. Open a conversation and choose **Open in Writers Room**. Select the messages that are the story. PortOS starts with your long messages, or with ChatGPT's when ChatGPT told the story. A text that is there twice is chosen once: an earlier version, or a passage pasted again later, stays unselected and says so. The line beside the button tells whose messages are chosen and how many stay behind. The draft gets each selected message whole and unchanged, in conversation order; only Windows line ends become plain ones. No model is called.

A Brain thread links the conversation and the work. The conversation shows the work it became, and the work shows **Developed from** with the conversation. Opening the conversation again leads to that work. **Start another work** makes a second one from other messages. When you delete a conversation that has a work, its images stay, because the draft can link them.

The Memory entry of a long conversation holds only its beginning. The complete text is in an archive that stays on the machine that imported it, so the message list, the filter and the search of the later messages work only there. To get them on another machine, import the same ChatGPT export on it. Existing entries stay as they are.

Importing a newer export keeps the images, voice clips and files that PortOS already has, also when ChatGPT leaves them out of that export. To add them to conversations you imported from `conversations.json`, import the ZIP of the same export.

When you delete an imported conversation on any of your machines, the machine that imported it also removes the archive, and the images, voice clips and files that nothing else links. A file stays when another Brain record, another conversation or a Writers Room draft links it. If PortOS stops before the files are removed, it removes them at the next start. Restoring a backup from before the delete brings the conversation and its files back on that machine. When it next syncs with a machine that has the delete, both go again.

## Write the Daily Log on several machines

You can write in the same Daily Log day on more than one of your machines, also while they are offline. When they sync, the day holds what you wrote on each of them, and every machine ends up with the same text. A line that is on both machines is there once. If you changed the same line on both, both versions stay and you can delete one. Text that you removed stays removed, unless the other machine rewrote it before the sync. The day keeps one Activity Digest and one goal scorecard, the latest. The Obsidian note of the day follows.

If one machine still runs a PortOS from before this, a machine with the current version merges for it.

## Exchange IdeaLoom lists with Obsidian

Open **Brain → Ideas**. IdeaLoom lists are separate from Brain ideas. Enable the integration and select an existing Obsidian vault to use **Import** and **Export**. Import scans only the vault's `Idea Loom/` folder. Review the per-note result for skipped, conflicted, missing, malformed and unavailable notes. An export keeps the properties, tags and text above the prompt that you added to a note.

If a vault note and local list both changed since their last exchange, neither is overwritten. Merge the changes by hand and rerun the exchange. If you only rename or move a note inside `Idea Loom/`, import records its new path, counts it as skipped and keeps your local edits for the next export. An externally deleted note is reported as missing and its local list stays available. To restore it, use the button that reads, for example, **Recreate 2 deleted notes**. It appears only after an import or export reports missing notes. Deleting a local list leaves its vault note alone. An undownloaded iCloud file is unavailable and must be downloaded before exchange.

**Export automatically after an edit** is a separate opt-in. It updates only an existing note without a conflict. Turning off either sync setting cancels pending automatic writes. The lists and vault identifiers remain local.

See [Privacy Center](./privacy-center.md) for data controls and [API Explorer](../API.md) for integration endpoints.


## Watch a saved source

Use the bell on a Brain link or a subscribed feed to open **Watch for changes**. A link can watch page text or RSS/Atom items. Include and exclude rules match case-insensitive substrings, with one keyword per line. With no include rules, every new item or text block is eligible.

The first successful check saves a baseline. Select **Alert for matches on the first check** to include existing matches. **Test without notifying** shows the saved baseline and current matches without updating the schedule or creating alerts. Later matching changes appear in Review Hub with a source link and a **Mark seen** action.

Checks run at intervals of 15 minutes or more. Only public HTTP and HTTPS sources are supported. A failed check marks the watch stale and retains the last successful baseline. Pause holds the watch until you resume it. Removing a watch clears its schedule and existing alerts. Watches and alerts stay on the current PortOS installation.

## Develop an idea overnight

In **Brain → Ideas**, choose **Draft in Workbench**, select an API provider and model,
and choose a text recipe. PortOS makes a private snapshot of the idea’s title,
one-liner, notes and the direction you explicitly enter. Capture or
classification does not queue anything. There is no automatic model fallback,
tool access, browsing, media generation, or publishing.

The Workbench attempts at most one queued draft during the 10:00–10:15 p.m. window in the instance’s
configured timezone, if Brain autonomy is set to Execute and its budget allows
it. It does not catch up on a missed slot or retry a failed attempt automatically.
When Brain automation is Off or on Dry-run, or its daily budget will still be used at the
next window, the Workbench drawer and an open queued idea say so and link to
**Chief of Staff → Config**. A draft that was interrupted is still marked as failed then.
Ready drafts appear in **Ideas → Workbench** and, with the pictures, clips and
tunes that commissions and Mind made, at the top of **Create → Creative
Commissions**. Like or dislike a draft there, or open it to add a note, see the
exact input, keep it, park it, or queue a revision with feedback. A new version
takes the place of the one before it, which stays one click away. An idea whose
render or draft failed is listed below its day with the reason. Your likes,
dislikes and notes become part of your [taste memory](./digital-twin.md);
feedback on a revision changes only that revision.

An open sketch has **Develop as…**: a Screenplay, Music Video, Storyboard, Story Builder story, mood board, track or
Catalog idea, best match first. It copies the sketch's title and text, with no model call, and carries its media: a
picture is pinned to the mood board, becomes a reference of the Music Video or Storyboard, the poster of the film and
the portrait of the Catalog idea; a clip is pinned to the mood board and waits with the unused footage of the Music
Video; a tune becomes the song of the Music Video and opens as the track it already is. The mood board a sketch started
from becomes the project's mood board. Media you deleted is left out. The sketch is kept, and it and the new record are
linked by a thread. A draft of a Brain idea links to that idea's thread, so the idea and the draft both show
"Developed as". **Develop as…** on the idea card starts from the original one-liner
and notes instead. A Music Video concept and a track hold 8,000 characters, a mood board
5,000 and a Story Builder story 4,000: longer text is cut and the toast reports the kept
and full counts. A screenplay keeps the whole text. The thread carries the parent idea's tags.
**Link to a project…** attaches the idea to a Film, Music Video, Storyboard
or Story Builder story already in progress, with no new project: the project shows
"Developed from" the idea and the idea shows "Developed as" the project. The idea
stores stay separate; this is a promotion path only.

### Ideas that already became something

PortOS compares each open idea with your Music Videos and Writers Room works, using
only their text: shared wording or matching names, never a model. Words such as "song",
"music video" or "untitled" do not count. When one fits, the
idea card says "Looks like this became" the project and why. **Link** records it as
above; a finished video or film, or one an autonomous run is making, adds nothing to
Today's Actions. **Not this** is remembered for every version of that project. Nothing
is linked until you say so. A project older than the idea, a done idea and an idea that
is already developed are never proposed, nor is a video whose autonomous run failed or
was stopped before it was finished.

**Unlink** beside "Developed as" takes a link back at any time and leaves the project as
it is. Unlinking, or deleting the project, also removes the to-do the link had added,
unless you changed it.

### Start from an idea

**New music video** and the Film library have a closed **Start from an idea** row. It
opens to your newest open idea, one older idea and one imported Catalog idea (the last
two change each day), plus a search over every open idea in both stores. In the music
video form the idea's text becomes the concept, which you can edit before creating. In
Film, one click makes the screenplay; **Undo** removes it and leaves the idea open. Both record the link described above. No model
runs. The row is absent when no idea is open.

## Research a question on the web

Turn on **Settings → Features → Web research**, which is off on a new install. Then open **Brain → Research**, write a question, choose a depth and an agent, and select **Start research**. **Quick** gives the agent up to 8 minutes and about 10 lookups, **Thorough** up to 30 minutes and about 40. The time limit is enforced. The number of lookups is advice in the prompt.

The run continues when you leave the page, and its result appears without a reload. One run per question and two runs in total are allowed at the same time. Nothing runs when PortOS starts or when you open the page, and a failed run is not repeated on another provider.

**Preview prompt** shows the exact text the agent receives: your question as written, then the PortOS instructions, which open from their own chip. PortOS adds no personal records. The prompt is saved with the report.

| State | Meaning |
|---|---|
| Complete | The answer has numbered citations and a source list, each source with a title, an address and a quote. At least one citation points to a listed source. |
| Partial | The answer did not have that form. PortOS keeps the raw text and the reason, and lists no sources. |
| Failed | The agent gave no answer, or its run ended with an error or at the time limit. |
| Cancelled | You cancelled it, stopped it on the Runs page, or turned the feature off. |
| Interrupted | PortOS restarted during the run. It is not started again. |

### Source checks

When a report completes, PortOS opens each cited address and looks for that source's quote in the page text. **Check again** on the report repeats it. A report saved before this check existed says its sources have not been checked; **Check sources** runs it. Nothing is checked when PortOS starts or when you open a page, and no model is used.

| Result | Meaning |
|---|---|
| Quote found | The words are on the page. PortOS keeps a short excerpt around them. |
| Quote not found | The page loaded as text, and the words are not in it. |
| Could not check | PortOS could not read the page (an address it does not open, an HTTP error, a timeout, more than 2 MiB, or not text, such as a PDF), or the source has no quote to look for. This is no fault of the source: many good sites refuse automated readers. |

"Quote found" means only that the words are on the page. It does not mean that the claim is right or that the report is verified, so open the source before you rely on it. Only differences in spacing, quotation marks and case are ignored: a changed word or number does not match, and neither does a quote the agent shortened with an ellipsis. A page that builds its text with scripts, or hides it from automated readers, can show Quote not found.

Only public addresses are opened, and a redirect is checked the same way; PortOS follows one redirect. One page at a time is read from each cited site. PortOS does not keep the pages. A citation number with no entry in the source list is marked in the text.

Reports show no images or HTML, and their links open only http and https addresses. Reports stay on this machine, in its database and in its backups, and do not sync to your other machines. Deleting a report also removes the copies of its text that Ask saved as sources, and keeps the run record under **Chief of Staff → Runs**.

### Ask about a report

**Ask about this** opens a new Ask conversation with the report attached. The report shows above the question box, and you can remove it until you send the first question. The conversation keeps it after that. Each question sends the whole report, marked as text from the web, and answers can cite it. If it does not fit the model, the question is refused instead of cut.

The report follows the rule for other outside text: a provider that can use tools on this computer does not get it, and the answer says so. Ask never finds reports by itself, so an ordinary question does not use them. After you delete a report, a conversation that had it attached takes no more questions.

### Research it again

**Research again** asks the same question with the same depth, provider, model and effort, and saves a new version. Earlier versions stay. **What changed** lists the added and removed sources and compares the two texts line by line. No model takes part. Two addresses that differ only after `#` count as one source.

PortOS keeps the newest 10 complete versions of a report and the newest 10 that did not complete. **Pin this version** keeps a version for good, outside that count.

**Research again automatically** is **Never** until you choose **Weekly** or **Monthly**. Choosing one is your consent for those runs, and the provider and model they use show beside it. Setting it needs the same host control as starting research.

- A run comes at the weekday or the day of the month, and the time, at which you set it. A monthly run set after the 28th comes on the 28th.
- A run that cannot start, for example because its provider is turned off, is skipped. The reason shows on the report. PortOS does not queue it, and never uses another provider.
- A run that was due while PortOS was not running, or while the feature was off, is not made up. A restart does not start a run twice.
- You get a notification only when a scheduled version has a source that the last complete version did not have, or when it did not complete. A run you cancelled sends none.
- Turning the feature off stops every schedule. Turning it on again resumes them.
- Deleting the last version of a report deletes its schedule.

### What the agent can do

A web page can contain instructions meant for the agent. The agent therefore gets web search and page reading, and no shell, file, MCP, plugin, browser or subagent tool. Arguments and most environment variables saved on the provider are dropped for these runs, because they could switch a tool back on. The run works in an empty temporary folder, which is removed afterwards.

Only CLIs with a documented switch for this are offered, and the server refuses every other provider. At present that is the **Claude Code CLI**, version 2.1.248 or later. An older version stops with an error instead of running with its tools on. A Claude Code provider on a local model, a hosted gateway or Amazon Bedrock is not offered, because web search does not work there. If Bedrock is turned on in Claude Code's own settings instead of on the provider, the run starts but cannot search. `webOnlyOneShotArgs` in `server/lib/provider/providerOneShotArgs.js` records why each other CLI is left out.

Claude Code reads pages from this machine, so each run goes through its own small proxy. The proxy listens on this machine only, needs a password made for that run, and stops when the run ends. It looks up every address once, refuses loopback, private, link-local and tailnet results and this machine's own network, and connects to the address it checked. A public name that points to a private address is therefore blocked. If the proxy cannot start, the run does not start. Page reads of private addresses and of names such as `*.local` and `*.ts.net` are also denied in Claude Code itself.

If you use an HTTP or HTTPS proxy of your own (`HTTPS_PROXY` on the provider, in Claude Code's settings or in the environment of PortOS), the run's proxy passes the traffic on to it after the check. This machine must still be able to look up the names of the pages. Some proxies accept only names. They look up the name again, so their own rules decide what it can reach.

One limit remains:

- **Managed settings.** Settings an organization installs for Claude Code on this machine still apply, including its hooks.
