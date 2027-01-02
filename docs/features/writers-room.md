# Writers Room

Open **Create → Writers Room**. Organize works in the library, open a work to edit its Markdown draft, and use the writing guide for craft references and length targets. Save draft versions to compare revisions. Backups need the PostgreSQL records and draft Markdown under `data/writers-room/`.

## Write and analyze

- Start a timed free-write with **Write for 10**. Finish or discard the exercise. A finished sprint attached to the open work can append its text to the active draft.
- Run evaluation, formatting, or script and entity extraction from the analysis controls. Results belong to the draft version the pass read. Re-run an analysis when the draft changes and the result is marked stale.
- Review characters, places and objects in the **Characters**, **World** and **Objects** tabs. Extraction can supplement entries and preserves authored character-framework values. Clear or edit those values directly when you want to revise them.
- Use the **Review** view to compare prose, script and media. Selecting prose highlights its mapped scenes and renders. Unmapped older images remain visible as orphaned. The Cast pane identifies missing authored fields. **Sharpen** offers a proposal, and you choose which individual changes to apply.

To continue a story that is in an imported ChatGPT conversation, open it from [Brain → Memory](./brain-system.md#continue-a-story-from-an-imported-chatgpt-conversation).

## Adapt a work

**Adapt** creates storyboard scenes and queues images for all scenes missing one. Check the renderer and expected cost before running it. Review results and replace an individual scene image from the storyboard. Images land in the work's media collection.

Use the Creative Director bridge to preview a treatment and send it to a new Creative Director project. Use Pipeline promotion to create a comic series and its first issue. The work stays linked to each destination. Promotion leaves out a storyboard made from an older text than the active version; use **From prose** in the Pipeline Storyboards stage to make a new one.

## Live assistance and peer sync

**Live Director** is off by default per work. Enable it to request draft continuations after a typing pause, then insert the suggestions you want. Each work allows 100 calls and 20 preview renders a day, and the panels show what is left. Budgets reset at UTC midnight. Other model analysis and render actions require an explicit action.

Writers Room content can sync between your own PortOS peers. Work records and draft bodies travel together across enabled peer categories. Scene images travel with their media collection.

When two machines changed the same work, the newer copy supplies its title, settings and shared draft versions. Draft versions that only one machine has are kept and sent to the other, so a rename on one machine never removes a version written on another. If the version you have active is new to the other machine, it stays active.

A work's record can arrive before the draft's text does, for example when the other machine goes to sleep in between. Writers Room and Film then say **The latest text of this draft is not on this machine yet**. The older text stays readable and you can keep typing, but **Save** and a new version are refused, so the old text cannot replace the newer one. When the text arrives, an editor without unsaved changes shows it at once. With unsaved changes, choose **Compare** to see both texts side by side, then use the saved text or keep both: yours becomes a new version and the saved text stays as the version before it. **Save my text anyway** does not wait. Your text becomes the current one on every machine, and the other machine keeps its own in Sharing → Conflicts. Use that button too after editing a draft's `.md` file by hand.

A finished Film render or a sprint you add while the text is missing is added to the draft by itself when the text arrives. This wait does not survive a PortOS restart: the render is then in Media History and the sprint in **Recent sessions**, ready to add.
