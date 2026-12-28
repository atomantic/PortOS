# Brain Training (POST, Power On Self Test)

Open **Brain Training → Launcher** to practice mental math, memory, wordplay, verbal agility, ideation and cognitive drills. A **Full** session runs the enabled drills. A **Quick** session samples one from each enabled domain. Morse practice is training-only.

## Choose a session

- **Test** records a score and history for the drills configured for that session. Math and language drills use configured time limits. Cognitive drills can be self-paced or stimulus-driven.
- **Train** gives immediate hints and feedback. Completed runs contribute to practice progress and recommendations. If the results screen reports a failed save, retry there.
- **Benchmark** uses fixed protocols with rotating forms. Compare those runs in the benchmark trend, which keeps results scoped to the active protocol and scorer. Record sleep, caffeine and stress at launch when you want comparable conditions. Treat scores as a practice measure.

**One drill** takes about a minute and starts on one tap, from the daily POST row in Today's Actions, the dashboard card, or the **One-minute drill** link beside a running Music Video or Film render. PortOS picks a due skill review, else the drill you did most in the last 90 days. It is scored like **Test** and saved by itself. If its time runs out while the page is closed or the phone is locked, nothing is saved unless you choose **Save Session**. After the render link, the result leads back to the page you left. The render link is hidden once today's POST is done, and hiding it lasts for the day. **More options** opens the launcher instead.

Adaptive math difficulty is opt-in. Preview its changes before enabling it. While the multiplication ladder is enabled, its current rung determines multiplication difficulty. Wordplay cache fill is an explicit action and shows the selected provider and model. Daily reminders are optional.

## Learn

Open **Brain Training → Learn** to learn new facts from your own cards. Paste a list or choose a text file with one card per line: the prompt, then `|` and the answer. `::` and two tab-separated columns also work. A third part such as `#008080` shows that color with the prompt. A deck holds up to 500 cards.

**Starter decks** cover color names, intervals and chord qualities, and key signatures. **Add** installs one deck. None is installed for you.

A new card is due right away. While you keep recalling it, it comes back after 1, 3, 7, 30 and 90 days, and it is learned after six passes in a row. A miss brings it back the next day. Your first answer decides the result. Showing the answer counts as a miss. Capital letters, spacing and closing punctuation do not matter, but accents do. Starter cards also take common spellings, such as `perfect 5th`, `Bb` or `F#`.

Due cards also join Quick and Full sessions in **Test** and **Train**. Turn this off under **Practice Plan** or **Config → Session Composition**. When nothing is due, extra practice leaves the schedule alone.

Cards stay on this machine and are included in backups. Deleting a deck deletes its history.

## Memory Builder

Add a song, poem, speech or sequence, then practice progressively revealed chunks, fill-in-the-blank, continuation, speed runs or spaced review. The spaced mode brings weaker chunks back sooner. A mastered text comes due once more after 30 to 90 days. That recall check scores your first attempt without hints, and reading the text while it is due means the attempt does not count as recalled. The built-in Elements song has a periodic-table practice view.

To learn a track's lyrics, open **Music → Generate → Lyrics** and choose **Memorize these lyrics**. Section tags are left out and each section becomes a chunk. The button then reads **Practice these lyrics** and opens the item, which plays the track when it has audio. If you change the lyrics, **Update from track** replaces the text. Sections whose words did not change keep their progress.

Capital letters, punctuation and the accents on Latin letters do not matter in recall, and an ad-lib in brackets may be left out. A repeated line that leads to different lines is not used for continuation questions in a session.

Use `PUT /api/meatspace/post/memory-items/:id` in the API Explorer to edit any other memory item by ID. New `lines` replace the text, and a blank line ends a chunk. Without blank lines, each line stays in the chunk it was in.

## Learning outcomes in PortOS Metrics

The PortOS Metrics report under **Insights** covers the last 30 days:

- `post.learning.memory.delayedRecallPct`: average first-attempt recall when mastered texts came due, with `delayedRecallReviews` for how many did.
- `post.learning.newMaterial`: current Learn deck inventory (`deckCount`, `totalCards`, `newCards`, `dueCards`, `learnedCards`) plus 30-day outcomes: Learn cards added, first-attempt recall percent and its review count, and how many cards were still recalled in the first check at least 7 days after you started them. The first practice of a card is left out because nothing had been learned yet.
- `post.learning.recallHorizons.learn`: Learn card inventory (`totalCards`, `dueCount`, and mutually exclusive `states` across `new`, `due`, `scheduled`, and `learned`) alongside practiced-card counts and recall percentages across the 1, 3, 7, 30 and 90-day intervals.

A percentage is `null` when nothing was measured. The report holds counts and percentages only, never card, deck or memory text.
