# Act on X likes and bookmarks

Comms → X → **Likes & bookmarks** watches what you like and bookmark on X and runs each new post through a checklist, so PortOS can pick up what you saved without you copying links around.

## Choose the account in PortOS

The X page starts with an enabled account. **X account in scope** switches accounts without leaving the current tab. Each account has its own saved-post inbox, watch settings, diagnostics, and drafts. **Accounts & safety** is where you add accounts and edit the selected account. The account and tab are part of the page link, so reopening that link restores both.

The account picker does not change which account is signed in to the managed X browser. For private likes and bookmarks, sign in there as the account you want to check.

## How it reads X

PortOS reads `x.com/<you>/likes` and `x.com/i/bookmarks` in its own managed browser (Dev Tools → Browser). Sign in to X there as the account you added on the X page. X shows likes only to their owner, so a browser signed in as someone else sees none. No X API key or paid tier is needed, and PortOS never posts, likes, replies or follows. If the browser is signed out, the check reports "Sign in to X in the PortOS browser".

The watch is off until you turn on **Watch automatically**. Pick likes, bookmarks or both, and how often to check (15 minutes to daily). **Check now** runs a check at any time. The first successful read of each source (likes, bookmarks) records what you had already saved there as **Saved before watching**, so turning the watch on, or adding a source later, does not act on years of old saves. Every read first confirms the PortOS browser is signed in as this account and stops with a hint if it is not, so another account's bookmarks never land here. Paste any post URL into **Add post** to run it through the checklist by hand.

On later checks, saves discovered below the first previously seen post in the same feed are also recorded as **Saved before watching**. Saves above that point, or on a page with no overlap, are eligible for triage.

**Which liked posts to watch** defaults to source posts: a like on a confirmed reply to any post stays out of pending triage. Quote posts still count as source posts unless they are themselves replies. Existing explicit settings to include all replies are preserved. You can instead skip only replies to your own posts or include all replies. Bookmarks and manual saves override the filter. Existing tasks and completed history stay intact. An unreadable post is not assumed to be a reply.

## Creator discovery

On a saved post, choose **Add creator reference** to record a public example and why that creator is relevant (or not) to your audience. This is separate from the action checklist: marking a post done, changing its triage note or refreshing its preview does not change the reference. References stay local to the account and are retained when old completed or baseline posts are pruned; you can explicitly remove a reference.

Enter the views and author follower count observed together, the publication and observation times when known, and whether the counts are approximate. For other public sources, describe the source in the reference notes. Empty counts and dates remain unknown, and zero followers cannot produce a ratio. The **Views / author followers** ratio describes reach relative to account size at observation; it is not an engagement, relevance or quality score. Compare posts at similar observation ages using the age filter, rather than competing a new post against one that has been collecting views for a week.

The creator reference, age and ratio filters apply across the saved-post collection (including older pages), independently of audience relevance. Use them to find examples worth learning from or creators whose work is adjacent to yours, including small accounts. There is no minimum follower count. References do not fetch additional X data, start agents, like, reply, follow or contact creators. They are operator-entered notes; delegated saved-post agents do not read or edit them.

## The checklist

Each new post is inspected through X's public post endpoint for a video, images, links and code repositories. That gives a suggested checklist:

| Action | What it does |
| --- | --- |
| Download the video | Saves the video with the Video Downloader (yt-dlp). |
| Study the style and test an original video | Queues a CoS agent that analyzes the look and music, distills a reusable prompt, and renders an original test clip with your default video model for you to review. |
| Add to a mood board | Imports the post's images or video into an existing mood board, or a new one. |
| Research the software for PortOS | Queues a CoS agent that researches the linked software against PortOS and files ready-to-work GitHub issues, unassigned and with no in-progress label. |
| Just liked, no action | Closes the post. |

When X supplies only an excerpt from a long-form post, the inbox shows **Read full post on X**. PortOS can still suggest actions supported by the excerpt, such as saving a video or researching a linked repository. It leaves the checklist empty when the excerpt offers no evidence for an action. Use **Refresh preview** to check an older saved post for this signal while keeping its sources and review history.

The suggestion is only a starting point. **Who handles new saves** decides who chooses the actions:

- **The Persistent Mind, on its wakes** (default). New posts join the Mind's queue of wake signals (**Mind → Wake inputs**). Every wake carries the oldest waiting posts as ids and detected facts, never the post text, until each one is closed. A post that is both liked and bookmarked is one item. A running Mind is also woken when a check finds new posts, unless that signal is switched off there, in which case posts only queue; a Mind that is off or paused is never started by this. To act, the Mind needs the **Read PortOS** and **Create tasks** grants; it uses the `x-saved.list`, `x-saved.act` and `x-saved.close` tools.
  Mind uses the direct tools first: download or save to a mood board, record a note, or search for and file a generic PortOS issue if issue filing is granted. An implementation agent is a separate decision, not a result of a video or software hint. **Let Mind queue local draft renders** opts one watched account into one original image or short text-to-video job per post through Media Gen. It does not use cloud, relay jobs to peers, publish media, or spawn a follow-up agent. The job receipt appears under the post with a Media History link. Completed drafts go into **Create → Media Gen → Collections → Research**. Review Hub and the notification bell link straight to the result; select **Mark reviewed** once you’ve seen it.
- **A one-off agent task per batch.** Each check that finds new posts queues one CoS task. It reads the posts through the API, chooses actions per post, and marks each one done with its reason. If it finishes without deciding a post, the post stays under **Needs a decision** and is not queued again.
- **Only me, here.** Nothing runs until you press an action.

Scheduled checks stop once they find the previous scan’s first three saves together in order. Likes and bookmarks have separate checkpoints. If the overlap is missing, the watcher scans its usual bounded window. **Check now** and every eighth consecutive scheduled check scan that window even if the feed appears unchanged.

A check that starts while another check of the same account is running joins it instead of reading the pages again.

Each agent that handles a post also files a GitHub issue on PortOS (after searching for an existing one) when it finds a missing feature, API or kind of data storage, or a redundancy or inconsistency in PortOS. Issues stay generic, unassigned and unlabeled as in progress.

When a saved reply has no video of its own, the video actions use the video on the post it replies to. If neither has one, both are unavailable and a style study is refused before an agent is queued. A quoted post's video is shown as context only.

Every action and its result (with links to the downloaded video, the mood board, Media History or the CoS task) is listed under the post. You can run or re-run any action yourself.

A style study stays **In progress** until its CoS task settles, and a post runs one pending study at a time. The study agent records its reusable prompt and the Video Gen history id of its test render on the post. When its task completes with that result, the study shows **Done** with the prompt (copyable) and an **Open test render** link to that exact clip in Media History. A study whose task is blocked shows **Blocked** with the reason and returns to **In progress** if the task is retried; you can also start a new study over it. A study that finishes without a result, or whose render or task no longer exists, shows **Failed** with the reason. Each attempt keeps its own entry. Every check also settles studies whose task changed while the server was not listening.

## Mind draft providers

**Chief of Staff → Mind → Wake inputs → Render providers** controls which text-only backends may make research drafts. Image and video permissions are separate. Existing account opt-ins keep working for local drafts; hosted drafts additionally require the X account's **Also allow approved hosted draft providers** setting. Drafts unrelated to X use the separate **Allow drafts outside saved X** switch, off by default.

Mind settings list image and video providers from the Media Gen catalog. **Review first** routes draft requests to Review Hub; **Explicit proposals only** requires an explicit review request, and **Off** disables both. Local defaults to Allow unattended, Grok defaults to Review first, and all other providers default to Explicit proposals only. Any listed provider can be opted in to unattended drafts per media kind. The Grok weekly quota preview does not grant a render. PortOS checks rules again at dispatch and does not switch providers or fall back to a paid API. The draft result goes to Research and to the ideas on **Create → Creative Commissions**, not to a publishing destination.

## API

All routes are under `/api/x/accounts/:id/saved` and need host control for writes.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `?state=new\|triaging\|done\|baseline&remoteId=` | Watch settings and posts |
| PUT | `/watch` | `{ enabled, sources, intervalMinutes, triage }` |
| POST | `/check` | Check now |
| POST | `/` | `{ url }` add a post |
| PATCH | `/:remoteId` | `{ state, note }` or, separately, `{ creatorReference }` (operator only; null removes the reference) |
| POST | `/:remoteId/refresh` | Refresh signals and suggestions for a saved post |
| POST | `/:remoteId/actions` | `{ action, note, boardId \| boardName }` |
| POST | `/:remoteId/style-studies/:studyId/result` | `{ prompt, videoHistoryId }` from the style-study agent; the render must exist in Video Gen history |

A readable preview with `signals.partialText: true` is an excerpt. Use the post's `sourceUrl` to read the full text.

Abuse Guard checks saved post text, reply and quote context, and links before automated triage, Mind reads, and delegated studies. Agent API reads screen the current preview again. Agents use only the screened excerpt for partial posts. Link destinations remain untrusted.

If screening blocks a post or cannot run, the inbox shows a hold with the reason code in `signals.screeningHold`. You can review and close it manually. Temporary screening failures retry automatically. For a flagged post, refresh the preview to allow a new check. Saved posts are stored per install and are not synced to peers, so two machines never repeat the same downloads or tasks.
