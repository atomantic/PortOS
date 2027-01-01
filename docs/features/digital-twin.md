# Digital Twin

Open **Digital Twin** to capture identity and calibrate how a model represents different contexts. Start with Overview and Identity, then add documents, autobiography, values, taste or goals as needed. In Documents, manage soul Markdown such as `SOUL.md` and `VALUES.md`. Use Interview and Enrich to collect more context, then review the resulting documents before exporting them. A document's text, title, category, weight and on/off switch sync to your other machines. The last change of the text and the last change of the settings each win on their own. Answers you gave in Enrich on two machines between syncs are all kept: the newer text wins, and PortOS adds the answers it never had at its end. An answer you edited or deleted in the newer text stays that way. PortOS keeps track of an answer from the moment you give it, so older answers, and a machine on an older PortOS version, follow the newer text alone.

You can work on the same goal on more than one of your machines, also while they are offline. When they sync, every machine has the progress entries, to-dos, milestones and check-ins that you added on any of them. If you changed the same entry on two machines, the last change wins. An entry that you deleted stays deleted, unless another machine changed it after that. For the goal's own fields, such as the title, horizon and target date, the copy of the goal that changed last wins. A machine with an older PortOS version still replaces the whole goal until you update it.

If you sync goals with the MortalLoom app on one machine, changes from your other machines reach the app too. Where you changed the same field of a goal in the app, the app's value stays. A goal or entry that you deleted on another machine is deleted in the app as well. A goal that you delete in the app is deleted on your other machines when they sync after the next goal change in PortOS on the machine with the app. Its subgoals stay and move up one level. If the app has the goal again later, every machine shows it again. While the app's file is missing or can't be used, goal changes wait for a later sync.

A goal or an open milestone with a target date gives one notification on the morning of that day, on the machine where you set the date.

## Calibrate and test

- **Overview** shows your trait scores, their confidence and gap recommendations. Low confidence and gaps identify where to add observations. **Recalculate** makes a local estimate from words in your documents and the questions you answered, and calls no model. The estimate also follows each document you add, change, switch off or delete. **Ask a model** sends your twin documents and traits to the provider and model you choose there. The gauge says which of the two made the scores. After a model run, each gap shows the questions the model wrote for it; Analyze Traits and an assessment keep a model's scores.
- **Personality** asks the AI models you pick to describe their own personality, and can score how well each one fits your twin. It calls a model only when you choose **Run Personality Test**.
- **Personas** adds named context-specific adjustments to the base profile. Only one is active at a time. Use persona-specific test runs before adopting a profile.
- **Test** covers behavioral, multi-turn, values-alignment and adversarial-boundary suites. A behavioral run covers up to 10 models. The run history records the selected persona, the score and the model that answered, also when you picked **provider default**. Open a run to see the verdict and the grader's reason for each test. The machine that made the run keeps these for the newest 10 runs of each suite, without the answers. Compare runs with their persona and model in view. A test whose answer call failed, or whose grader call failed or gave no readable verdict, is **not scored**: it counts in neither the score nor the total, and a run with no scored test has no score and is not added to the history.
- Older installs kept "sounds like me" ratings from the retired feedback loop in `digital-twin/feedback.json`. Ratings no longer change the twin. To erase the test-response excerpts it saved, see [Historical Digital Twin cleanup](./privacy-center.md#historical-digital-twin-cleanup), or delete the file under Data Manager → Retired feature data.
- Paste a transcript for interview analysis or compare spoken and written samples for qualitative style guidance. Upload an image deliberately when using image identity analysis. Analyzing a pasted assessment applies trait updates and creates new documents at once; an existing document changes only when you press **Replace** on its preview.

## Bring in your data

The Import tab accepts Goodreads CSV, Spotify extended history, Letterboxd exports and iCal files. PortOS reads the file itself and sends a summary of it to the provider you choose; the tab names what the summary holds for each source. An uploaded file can have up to 38 MB. For Spotify you can choose several files at once: PortOS joins them, the newest first, up to the same size, and names the files it did not read. For a calendar it adds up the hours per kind of event, without all-day events and with a recurring event counted once. Review the analysis before saving it. A suggested document whose filename already exists shows **Replace**, which overwrites its whole text and keeps its title. The Spotify browser workflow uses the managed browser's existing sign-in and opens Spotify's Account Privacy page. If the package is pending or needs confirmation, finish the download in the managed browser and check again, or upload the Spotify JSON manually. A check imports the newest history file that was downloaded since the first unfinished check; older files in the folder are left alone. A downloaded file is removed after it is analyzed, and kept if the analysis fails.

When a model you chose gives no reply PortOS can read, the action reports a failure and keeps your input. It does not show an empty result or a local estimate in its place.

## Life stories and the Legacy Bundle

**Weave** in **Autobiography** writes one narrative from a chain of stories and saves it with the chain. PortOS marks it as out of date when you edit or add a story, and deletes it with a story it was made from.

**Legacy** makes a zip of your identity, personas, social accounts, life stories, Brain, goals, decisions and health summary as Markdown and JSON. Its `README.md` lists what the bundle holds and what it leaves out.

## Use your voice and taste in prompts

Ask Yourself uses your active persona and enabled Soul documents. Writers Room continuations, revisions and script work, Series Pipeline text stages, Creative Director treatments and plans, Music Video briefs, treatments, cast direction and shot plans, and Creative Commission sketch sets use a bounded briefing of the active persona and enabled creative documents such as Aesthetic Preferences, not general identity documents.

Manage this context in **Personas** and **Documents**. These workflows send the briefing to the provider selected for the task. Privacy Center records are excluded. A Chief of Staff task gets this context only when its form ticks **Include Digital Twin**. With **Inject Privacy Vault identity facts** on, such a task also gets the vault records you share with the twin, and nothing else gets them.

## See what your choices say

**Digital Twin → Taste → What your choices say** lists what you liked, disliked and picked, newest first, with a link to each: commission reactions, stars, ratings and notes on media, mood board looks and pins, music video marks and take notes, Music Video and Film takes rejected for **Wrong era or look**, takes you chose over others in finished videos and how a release was received. It calls no model. A take rejected only for a fault of the render, such as extra people or a talking mouth, is not listed: it says nothing about your taste. One project or board adds at most 20 rows, and an item without a prompt or a note is counted but not listed. The same list is at `GET /api/digital-twin/taste/reactions`.

## Teach PortOS what you like and avoid

**Digital Twin → Taste → What you like and avoid** is a short memory of your aesthetics: likes, things to avoid and open questions, each for images, video, music, writing or everything. PortOS writes its likes and dislikes at the top of your Aesthetic Preferences document (`AESTHETICS.md`), so every workflow that reads the briefing gets them.

- **Learn now** sends one model your recent choices with their prompts and notes, and what you listened to and watched most. The model may add, change or remove entries, and each change must cite the choices behind it or it is dropped. With fewer than five new choices no model is called.
- **Schedule and model** repeats that weekly, or as often as you set. It is off until you turn it on. Learning runs on your default model unless you choose another one that works without tools.
- Open an entry to change it, see the choices it came from, pin it or delete it. A run never changes an entry that you wrote, changed or pinned, and never adds back one that you deleted. If new choices disagree with it, PortOS asks you instead: keep it, change it or remove it.
- The other workflows read about 3,000 characters of likes and dislikes, your own and the surest first. An entry beyond that is marked **Not used: no room**.
- An entry marked **guess** rests on weak evidence: one star, one take, or one mood board. Prompts say so. A note in your own words, or the same thing in two places, makes an entry surer.
- When a store of your choices cannot be read, the run stops and changes nothing.
- **What the last run sent** shows the exact prompt. That record stays on this machine. The memory itself syncs to your other machines.

Edit likes and dislikes here and not in `AESTHETICS.md`: PortOS writes its lines in that document again after each change. Everything you write there yourself stays, also a line you add to one of its lists.

The cross-domain narrative on **Insights** reads the same likes and dislikes. A taste profile that an earlier version wrote from your answers stays visible until the memory has its first entry.

## Use taste in a Music Creative Commission

In the commission editor, opt into the Digital Twin source, set the observation window, anchor count and exploration level, and choose a music engine. **Automatic** uses an installed local engine that can make the length you set, never a hosted one, and a commission without the Digital Twin source always works that way. The form says how long a track the engine makes. The scheduled job uses bounded anchors and what you like and avoid in **Music** and **Everything**, the surest entries first. While no entry is about these, it uses the summary of your music answers. It records the engine and recipe in run history. If the source has no usable anchors or no engine is ready, the job records a skip. Raw listening history and detailed recipe provenance stay local. Without a password, another device cannot read commissions, sees a Creative Director project without its goal or plan step inputs, and sees the track render without its prompt. Use **more familiar**, **more experimental**, **keep anchors** or **change anchors** feedback to steer later runs.

See [Privacy Center](./privacy-center.md) for local data controls and [API Explorer](../API.md) for live endpoints.
