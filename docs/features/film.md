# Film

A film in PortOS is a screenplay whose shots have a length. You write the
script, give each shot a picture, add sound and cut it into a video. You can
read and rehearse a film without a song or a model.

A film and a [Writers Room](writers-room.md) draft are the same work. Editing
one edits the other.

## Start a film

Open **Create → Film** and start a new screenplay, or use **Open in Film** on a
Writers Room draft.

The script is plain text. Start a scene with `INT.` or `EXT.`. Put a blank line
between paragraphs. A note above a shot gives it a name, a length and,
optionally, a camera direction:

```text
EXT. STATION - MORNING

[[SHOT platform 6s | Locked wide]]
The last train leaves.
[[SOUND The rails hum.]]

LEE (V.O.)
I used to count the carriages.
```

- A scene without a shot note gets one eight-second placeholder shot. It cannot
  hold pictures or 3D blocking, so name your shots.
- Keep shot names unique and stable. Bookmarks, blocking and settings follow them.
- `(V.O.)` after a speaker's name makes the line narration.
- `[[CHAPTER crossing | The Crossing]]` starts a chapter you can cut on its own.
- Any other `[[...]]` line is a note to yourself. It is never spoken or sent to
  a model.

## Order of work

1. **Write and rehearse.** Play the script against the clock and fix the timing.
2. **Plan the look.** Set the [frame](#set-the-project-frame), camera setups and film look. Record
   facts that must stay true across shots, such as who holds a prop. 3D blocking
   is optional.
3. **Test the riskiest shot** before you pay for many.
4. **Make stills**, one for each shot. See [Review and generate](#review-and-generate).
5. **Make clips** from the stills you approve.
6. **Add sound.** Voices, music, effects and recordings.
7. **Render.** Open **Render & export** in Film and choose **Render MP4**.
   Watch progress, cancel or play the finished movie here. Film reuses one
   working cut per film and one per chapter. **Check or rebuild MP4** verifies
   the file against the saved Film. An MP4 from before January 2027 can play a
   dissolve as a hard cut, so a film with a dissolve then renders once more.
   **Advanced · Separate timeline and export → Prepare separate full-film cut** makes an independent editing
   copy. Choose **Render chapter** for a named chapter. An agent can also cut a
   teaser from chosen shots in any order, where each shot keeps its own way in
   and out (a dissolve or wipe out of it now leads into whichever shot follows,
   and the last shot has none to dissolve into) and the film's sound is left out
   while each clip keeps its own level. In Publish a teaser is a release of its
   own, as a plain timeline's is, and never replaces the film's release.
8. **Check the export.** See [Review an exported cut](#review-an-exported-cut).

The 3D view has the film's shape, so a 9:16 or 2.39:1 film shows what is in the
frame, also when a set's saved camera was made in another shape. The lens stays
as it is: a narrower film shows less at the sides, as a crop does. **Orbit** is a
wide view of the set through the shot's lens, and its drawn camera has the film's
shape. Dashed lines show what a narrower film keeps of the view.

Direct a shot in **Orbit**, with the film paused:

- **Drag a person** to move them over the floor. Their height stays. The new place
  is a mark at the playhead, so someone who has other marks in the shot now moves
  between them. **Escape** or a second finger puts them back. A click opens the
  person's card in **Blocking**, where the number fields set an exact place.
- **Use this view as the camera** keys your view at the playhead with the shot's
  lens, and turns Orbit off. In a shot with other camera keys, the camera then
  moves between them. A person in **Keep in frame** is let go, because the camera
  would turn to them. In a point-of-view shot the person holds the camera, so the
  button is off.

Each is saved once and is one **Undo** step.

In the 3D Stage, a character linked from Cast uses its attached Mixamo or CC3
humanoid avatar at each instance's blocking marks. Use **Attach to Cast** in the
Humanoid Avatar editor to make the model available to the Stage. Cast without a
supported avatar still appear as capsule figures.

To move a shot, drag it on the Timeline or use the **Move** buttons. It can
move anywhere in its chapter. A shot that moves into another scene takes a copy of
its own scene heading, so its place and prompts do not change. When shots of the
scene it cut into follow, that heading is written again after it. Moving the shot
back removes the extra headings. A heading with no text left under it is removed.
A shot cannot move into another chapter, and both shots need a scene heading to
move between scenes. **Undo** reverses the move in one step.

To split a shot, move the playhead to the new cut and press the scissors on the
Timeline toolbar. The second half takes the fade out, the effect on the cut, the
end frame, and the text and glitches that come after the cut. Both halves keep
the look, and 3D blocking keeps its timing. **Undo** restores the shot with its
effects, clip start, speed and blocking. Changes you made after the split are
undone first, one by one.

To join two shots, select one and use **Merge with previous** or **Merge with
next** on the Timeline toolbar or in the Shots panel's **More shot actions**
menu. On a narrow Timeline the toolbar shows these actions as icons; each keeps
its name as a tooltip. The other shot goes away, its script text joins this one, and its stills
and clips become alternate takes here. **Remove shot** deletes a shot, its takes
and its text; the files stay in the gallery. Undo reverses both.

Every edit of a shot saves the script at once: a move, a split, a merge, a new
length, a coverage plan, and a shot you add or remove. So does every edit of a
take. Only what you type, and a change of the chapters, waits for **Save
script**. If you typed something and then edit a shot or take, both are saved.
**Undo** then takes back the edit, and a second **Undo** takes back what you typed
before it, which is called **Script typing**. Undo and Redo save too.

A merged shot takes its settings from both sides, whichever shot you keep:

- 3D blocking joins both shots' marks and camera keys at their film times, so
  nothing stretches. The set, saved view, point of view and aim are the kept
  shot's. When the kept shot has no camera keys, the other shot's camera keys
  are left out so that the saved view stays. When the two shots use different
  sets, the other shot's marks are left out and the kept shot's marks hold over
  its part.
- A track with **Follow shots** on plays both parts when the second starts where
  the first ends in its sound, as with two neighbouring shots or the halves of a
  split. Otherwise the sound of the shot whose take now plays keeps its time,
  the rest is silent, and the message after the merge says so.
- A soundtrack cue placed at either shot keeps its film time, and so does each
  spoken line. See [When a line starts](#when-a-line-starts).
- When the kept shot has no take of its own that you can use, it plays the other
  shot's take with that clip's start, speed, reverse, volume and framing.

- The earlier shot gives the way in (its transition and wipe in).
- The later shot gives the way out (its fade, transition or wipe out and the
  effect on the cut) and the end frame.
- Timed glitches of both stay at their place in the film. A shot holds eight:
  switched-off ones go first, then the latest, and the message after the merge
  says how many went. A whole-shot glitch stays only from the kept shot.
- Text is the kept shot's, at its old place in the film. A kept shot with no
  text takes the other shot's.
- Text that the earlier shot held past its own end is left out, and its glitches
  there stay at the cut.
- A zoom or pan that goes on across the cut becomes one move.
- Look, framing, mirror, sound, speed and reverse are the kept shot's. Its clip
  start moves so that its picture plays at the same film time. Where the clip
  has no more footage for that, the start stays at 0 and the message says how
  far the picture moved.

Splitting a shot and merging the halves gives back its effects and clip start.
**Undo** restores the kept shot's settings.

To change how long a shot plays, use **Shot length** under the clip in the shot
editor: type it, step it by a frame, drag the end of the cut window, or pause on
a frame and press **Set Out here**. **Change film length** moves the later shots
with the cut. **Keep film length** makes the next shot longer or shorter by the
same amount. It saves by itself, and Undo reverses it.

You can also drag the cut between two shots on the Timeline. Moving a cut keeps
both pictures where they are in time. The clip start of the later shot changes
with it, and so do its glitches and any text with a start time; a reversed clip
before the cut changes its clip start instead of sliding. A clip that starts at 0
has nothing earlier to show, so a cut moved earlier shows it from its first
frame. Text or a glitch that ends before the new cut is hidden or removed. PortOS
says so when a move cannot keep something in place. The drag saves itself, and
**Undo** reverses it. **Keep film length** does the same, and so does **Apply to
timeline…** in Plan coverage, except that a shot the plan gives a clip starts
that clip where the plan says.

If you change the text, a glitch or a cue after the move, **Undo** moves the cut
back and keeps your change at its time in the film. A glitch you changed gets its
old times back when PortOS can tell which one it was: no other glitch in the shot
has the same times. **Redo** gives back what you had before **Undo**.

The 3D marks and camera keys of both shots keep their time in the film too, also
with **Shot length**; those that fall outside a shot become one at its edge,
which holds the position at that moment. The same holds for a length typed in the
Script panel, once the script is saved, and for a length set by a credits card.
PortOS names the shot when marks move to its edge.

The spoken lines of the later shot, and the sound cues placed at either shot, also
keep their time in the film. When the cut moves past a cue, earlier or later, the
cue is then listed under the shot that now plays at that time. A cue that started
after the end of its own shot before the move keeps that shot. Moving, adding or
removing a whole shot still moves its lines and cues with it.

To keep just the frames a shot plays, preview a saved clip, drag the highlighted
source window and click **Trim to new take** beside the cut times. The new clip
goes into the cut at the same shot length and speed. The original stays in
Takes. **Undo** restores the previous take and its start time.

When a shot's clip runs out before the shot ends, **Shorten shot to …** under
the clip timing makes the shot as long as the clip, with the same choice.

### Frames, loops and date stamps

In the shot editor, **Frames** sorts a shot's stills into **Start**, **End** and
**Unused**. Clips open on the start frame and move to the end frame. Tap a still,
then choose **Use as start frame** or **Use as end frame**. When the cut plays a
still, that still is the start frame. **Start from previous shot** and **End frame
from next shot** take the picture the cut shows of the neighbor, a still or a clip
frame, and flip it when exactly one of the two shots has **Mirror** on, so the
frames meet as the cut shows them.

**Make GIF loop** plays pictures over and over as a silent clip for the whole
shot, made on this machine at no charge. Start with the shot's stills and add any
saved picture. Set how long each one stays up. **Overlap** keeps a picture beneath
the next, and **Photo stack layout** spreads them like prints on a table.

**Date stamp** puts a camera date or a photofinisher's stamp on a still. It adds
a new take and leaves the original as it is.

**Add take note** says what to change about one take. Editing that take starts
from it. **Shot notes** are about the whole shot. Both stay in the script.

To fix one fault without losing the rest, open **Compare** and choose **Use as
baseline** on the take that is nearly right. List what must stay and the fault to
fix, then check each new take against it. The cut doesn't change.

### Set the project frame

Save the script, then select the aspect ratio in the Film header or open
**Project → Project frame**. Choose an **Aspect ratio** and **Frame height**.
For instance, 4:3 at 1080p makes a 1440×1080 picture. Films without a saved
frame use 16:9 at 1080p. **Film Look** edits the same setting. A new version
inherits the frame and can change it independently.

To use the same footage in a wide, classic or vertical cut, set **New footage**
to **Always 16:9**. This requests widescreen stills and clips when you change
the output aspect. For image-to-video, start with a wide image because the
generator may follow its shape. **Match output** keeps the original workflow.
The choice leaves existing takes intact.

**Fit whole take** keeps all four edges and can add bars. **Crop to fill**
centers a window inside the picture. Check it on Stage, then open a shot and
use **Shot framing** to move the window left or right, or up or down for a
tall source. Select **Fit** for a title that needs the full width, or
**Project** to follow the film again. The setting belongs to the shot and
follows it across takes. Borders already in a file are part of the picture.
Use the original footage when available.

**Zoom** goes from 100% to 300% and works for clips and stills. Above 100%
you can place the window with both **Horizontal** and **Vertical**. When the
take has fewer pixels than the frame needs, a line says **The picture is
enlarged beyond its own size**. You can still use it.

Select **Move during the shot** to push in, pull back or pan. The second
column sets where the window is at the end of the shot, and the picture above
shows that end while you change it. The move starts and stops softly and takes
the whole shot, at any clip speed. **Swap start and end** turns it round.
**Play** shows the move of a still. If you change the length of the shot, the
move takes the new length. A split keeps each half moving as it did, and so
does moving the cut between the two halves.

For a phone cut, make a new version and choose **9:16**. A 1080p wide
project switches to 1080×1920. Older portrait cuts keep their saved height.
With **Always 16:9**, new footage for this size still uses 1920×1080.
Only the middle 32% of a wide take is visible in a centered portrait crop.
Keep key details near the center or reposition the window per shot.

**Render & export** shows the next cut’s size, each prepared cut’s size and
the last MP4’s size when known. After changing the frame, save and choose
**Render MP4**. Check the dimensions before publishing.

### Keeping exports

Film verifies the replacement before moving superseded, unused exports to
Trash. If a render fails or you cancel it, the previous file stays available.
The latest verified full-film export of each exact native aspect ratio stays
available; an exact current release binding, a saved take, shared file, active
publishing or unfinished review can keep an additional MP4. An explicit slot
replacement may retire its old format if that exact file is no longer bound.
Earlier posted receipts and completed review notes remain as history, not permanent file pins.
An existing kept render remains protected until its pin is removed in Advanced.
Use **Advanced · Review earlier Film renders** in **Render & export** to see the precise
eligible files, byte counts and reasons before moving old MP4s to Trash without
deleting the Film or its saved cuts. Source footage and all Film versions stay
in the library.

You can keep working while a film renders. If the film changes before the
render ends, the finished MP4 is still saved, is marked as an earlier edit,
and moves no other export to Trash.

Open **Media Gen → Timeline → Show Film cuts** to inspect Film timelines.
Editing a managed timeline makes it an independent copy. Film keeps earlier
manual edits separate. Before deleting a timeline, expand the file summary
to see the names, sizes and reasons for keeping exports. **Keep all exports**
removes just the edit. Otherwise eligible files move to Trash, where they
continue using space until Trash is emptied. Original takes stay in place. Open **Earlier exports** in
Timeline to review older files and MP4s whose timelines have been removed.

### Bring an existing Timeline into Film

Open a standalone Video Timeline and choose **Move to Film**. Review the count
of clips, overlays, audio tracks and existing renders, then choose **Adopt in
Film**. This creates an independent Film project that opens directly in the
same cut editor. It does not create screenplay shots, rerender media, copy
assets, change release links, or remove the older Timeline gallery. Existing
Timeline bookmarks still open the cut.

The adopted Film follows its timeline. Renaming the cut renames the Film, and
deleting the timeline also removes the Film from the library. A Film left
behind by an earlier delete offers **Remove** on its library card.

The editable cut and its Film owner stay on this instance and are included in
normal local backups. Film's portable project bundle does not yet support
these independent timeline lanes; export the existing MP4 for now. Ordinary
screenplay Film projects, their prepared cuts and Creative Director assembly
retain their existing behavior.

### Shot effects

In **Shots**, filter by **With active effects** to find treated shots. Choose
the lightning bolt beside a shot or expand **Shot effects** in the editor.
The editor keeps that section open when you step between shots. Its settings
save automatically for all takes. If a save fails, choose **Retry** in the footer.
A different setting that another page saved meanwhile is kept with yours. If it
changed the same one, Film says so and shows the saved value.

- **Transitions** controls the cuts. Choose **Effect in** and **Effect out**,
  then set **Into next shot** or **At the end** for the last shot. Watch the
  handoff on **Stage**.
- Under **In-shot effects**, **Add effect** places an effect halfway through
  the shot. Choose its style, start time, length, repeats and strength. To
  place it at the playhead instead, choose a tile in **Effects**.
  **Manage effects** opens the controls for the shot at the playhead.
- In **Cut window**, use **Jump to effect** to pause on a timed effect.
  Clear **Preview effects** to compare the same frame without in-shot effects.
  This keeps the framing, timing and saved settings. **Full source** shows
  the original clip.

A shot holds up to eight in-shot effects. Strength zero turns an effect off
and keeps its slot. Use the × on its row to free the slot. Transitions have
separate controls.

A wipe holds the outgoing shot's last frame while the incoming shot plays.
**Sync roll** moves both pictures upward in steps with a dark bar between
them. Beat toggles play only in the preview.

Cuts prepared when wipes were preview-only omit them even if the cut still
looks current. In **Render & export → Advanced · Separate timeline and export**, choose **Prepare separate full-film cut** or a
chapter's **Prepare cut**, then **Render MP4** beside the new cut. This leaves
your existing Video Timeline edits in the original cut. Rendering the original
cut again uses the same saved timeline.

### Copy settings to other shots

Choose **Apply settings to other shots…** in the shot editor or under **More
shot actions** in **Shots**. Tick what to copy: the look, framing, speed, clip
sound, way in, way out or text style. Then tick the shots, or choose **All** or
**This scene**. It saves once, and one **Undo** takes it back on every shot.

- A setting this shot does not have is removed from the others. A look that is
  the same as the film's makes them follow the film.
- A shot that cannot use a setting keeps its own, such as speed on a still or a
  dissolve out of the last shot. The panel says which settings and how many shots.
- At a cut between two ticked shots, the way out of the first one plays.
- Clip start, timed effects, screen direction, words, prompts, references, end
  frame and camera setup are never copied.

### Copy 3D blocking to other shots

Blocking is copied in the **Blocking** panel, for the shot at the playhead. A
conversation is blocked once and then only its cameras change.

- **Continue from previous shot** takes the previous shot's set and people, each
  where they are at the end of it, as one mark each. It works once the previous
  shot is blocked.
- **Copy to other shots…** copies to the shots you tick. **People and set** is
  the set, who is in the shot, their marks, poses, eyelines and who is in frame.
  **Camera** is the saved camera, camera keys, point of view and the person kept
  in frame. It says how many shots have blocking that will be replaced.

Each copy saves once and is one **Undo** step. A shot of another length plays the
same movement over its own length. A shot without a fixed name is not offered.

- With **People and set** alone, a shot keeps its camera. Its saved camera goes
  back to **Default** if the set changes, and its point of view or person kept
  in frame is cleared if that person is not in the copy. Camera keys stay where
  they are, so check them after a change of set.
- With **Camera** alone, shots without blocking are left out. A saved camera is
  taken only on the same set, and a point of view or person kept in frame only
  where that person is in the shot.
- A version holds at most 20,000 marks and camera keys. A copy over that is
  refused and changes nothing.

### Use 3D blocking with a generator

A generator follows a picture or a movement better than words. In the **Blocking**
panel, save the shot at the playhead as either one:

- **Save this frame as a layout** makes a still of the frame at the playhead. **Use
  as layout start frame** then opens the clip form with that still and turns on
  **Start frame for layout only**. Choose Grok and add clip references for faces,
  clothes and surfaces. Without a reference, or on another renderer, the clip
  opens on the plain figures themselves. The form says so. The switch stays on
  for later clips of this shot until you turn it off. A layout cannot be used
  with **End frame from next shot** or **Trade start and end**.
- **Save as a rehearsal clip** makes a silent clip of the whole shot at 24 frames a
  second, up to 12 seconds, and keeps its first frame as a still. **Borrow its
  motion** then opens the form that takes the movement from the clip and the
  people from your stills.

Both are drawn on this machine from the saved version, with plain figures and no
names. They have the shape and size of the film's new footage: a 9:16 film with
**New footage** set to **Always 16:9** gets a 16:9 picture. No model is called.
One runs at a time, and **Cancel** leaves nothing behind. The set is the built-in
floor, room or plaza, or a Place's greybox. A set made in Blender does not show,
as in the 3D view.

The results are takes of the shot, named **3D rehearsal** and marked
**Rehearsal**. They stay out of the cut, are not counted as rejected, and a
cleanup of unused takes leaves them alone. They come first under **Start frame**
and **Motion from**. To show one in the cut anyway, choose **Use in the cut** on the
take. Without that approval it is never in the cut. A copy of PortOS from before
this feature keeps them out of the cut too, but shows them as rejected.

### Analog picture and signal loss

Film and Music Video share the same controls. In Film, **Film Look** shows
**Whole film** (picture style, project frame and the film's look) or **This
shot** (that shot's own look). In **Film Look**, choose a CRT
preset for the continuous picture. Try **Daylight tape** for bright exteriors,
**Tungsten relay** for green and amber interiors, **Cherry neon** for red light
against blue shadows, **Ice monitor** for a cyan monochrome image or
**Midnight blue** for shapes just visible in the dark.

Under **Display**, set **Scanline pitch** to 4 px for a fine raster at 1080p
or 9 px for more separation. **Phosphor pitch** sets the size of the color
pattern independently. Turn **4:3 tube aperture** all the way up for a rounded
black surround. It crops the center of the picture. Keep faces within the
middle 61% of a widescreen frame. The aperture stays put when the signal
rolls. Set it to zero in a shot's own look to let the picture fill the frame.

Open **Position & size** on an in-shot effect or a glitch at either cut.
Drag the crosshair or use **Horizontal** and **Vertical** to move the effect.
Negative values move left or up. **Top**, **Bottom**, **Left** and **Right**
start with half the picture. Adjust **Width** and **Height** to narrow the
affected area. The picture stays in place and the frame clips any overhang.
**Center** keeps the size. **Reset placement** restores the whole frame and
keeps your timing, strength and other settings. A **Horizontal slit** wipe
has its own vertical offset and opens to the full picture.

Choose **Signal tuning** under **In-shot effects** to adjust the moving
picture on Stage or in the shot editor's cut window. Drag a dial up or
down, or use its arrow keys. Sliders preview as you drag and save on release.
The shot keeps its source clip. Use **Preview effects** to compare the same
frame with and without the effects.

- Start with **Vertical weave**. **Intensity** bends columns up and down.
  **Ripple** controls the fine interference separately. **Density** sets
  how many ripples cross the frame. Choose **Horizontal** for a sideways
  pull on rows, or start with **Tracking bend**.
- Set **Position** and **Width** on the band. The solid line shows its
  starting center. **Travel** moves it toward the dashed line over the
  effect's duration. Negative travel moves left or up. **Waves** sets
  the number of bends. **Speed** reverses below zero and **Phase** sets
  the first shape. Set speed and travel to zero to hold that shape.
- **Cobalt** and **Green** tint the midtones while keeping blacks dark and
  highlights bright. Pick any color, set **Tint mix**, and choose **Whole frame**
  or **Band only**. **Crossed signal** moves a cyan band up the picture.
  **Fringe** separates the color channels. **Scan lines** cover the frame.
- **Whole shot** follows trims and starts again on each split. Clear it
  to place a burst, down to one frame at 24 fps. Repeats restart the same
  band. For a blue hold with a temporary bend, keep Cobalt on the whole
  shot and add Tracking bend in a second row with its own start and length.
  The cut-in and cut-out versions use a fixed nine-frame vertical weave.

Use **Signal loss** under **In-shot effects** to interrupt a moving shot. It
needs a half second and three free slots. It adds three events you can move,
shorten or remove separately. At 24 fps on a shot of two seconds or more,
the rows bend sideways for six frames, the image wraps over a dark seam for
twelve and color breaks up for six. On shorter shots the sequence takes half
as long. The actor keeps moving throughout.

| Choose | What changes |
| --- | --- |
| Sync fold | A sideways ripple peaks in an angular tear and settles. |
| Field stack | Two parts of one moving shot share the screen, separated by a traveling black bar. |
| Sync roll | A wipe brings the next shot up under the held last frame of this one. |
| Chroma unlock | The colors separate, shadows turn bright and static rises from the bottom. |
| Raster contour | Highlights bend coarsening lines as the darker picture falls away. |
| Beam slit | Two bands narrow to offset blue slivers and reopen. |

To keep a caption legible across a fault, add it as shot text. To make a
counter break up with the image, include it in the source footage.

### Shot text and credits

Open the **Text** panel, or choose **Add text** in the Timeline toolbar, the
**Shots** menu or the shot editor. Type a title and an optional second line, and
set when they start and end within the shot. The panel plays them over the
shot's picture, and the Stage and the prepared MP4 cut show the same.
Clear **Show text on Stage and in cuts** to hide it without losing words,
timing or versions. Reopen **Text** on that shot to bring it back. Existing
cuts keep their earlier settings until you update them.

**Designed by AI** asks the default model to design the title as film title
sequences are designed. Write a direction, such as "thin serif letters drift
into focus, hold, then burn away", and press **Design title**. **See what is
sent** shows the exact request. The answer is a small drawing program, checked
in an isolated browser before it is saved. It always runs in a worker that has
no page, no network and no files. **Change this version** revises the design in
words. A design that finishes after its text or shot was removed is dropped. Up to six versions stay, and tapping one shows it. The words
and the timing stay editable without another request. **Design placement**
lets you drag the sliders or type exact offsets in output pixels. Positive **X**
moves right and positive **Y** moves down. **Size** scales the whole design
around the frame center. Adjustments apply across versions and stay proportional
when the output resolution changes. **Reset placement** restores the selected
design's original layout.

**Simple style** has a font, look, size, color, nine places, an arrival (fade,
rise, slide, type on or at once) and an exit. Switching between the two keeps
the designs. A film bundle from someone else arrives with its designs switched
off, because a design is code.

In **Shots**, open **More shot actions** and choose **Add credits card** to
append a timed credits shot. Use the same layouts, credit blocks, social
labels, and image backgrounds as Music Video credits. **Use finished artwork**
holds a complete uploaded design for the selected length. Select the shot and
choose **Edit credits** to revise its duration or design.

To try another edit without losing a cut, choose **Duplicate** in the Video
Timeline project list or editor. The copy opens with the same clips, overlays,
sounds, effects, size and frame rate, and uses the same media files. Exports and
suggested edits stay with the original. A copy of a Film cut stays linked to its
film, and **Update cut** is not offered for it. A copy of an adopted cut has no
Film; **Move to Film** can give it its own.

In Video Timeline, edits save automatically. **Save now** commits pending changes.
**Render** creates the MP4. Choose **Download MP4** beside **Open last render**
or return to **Render & export** in Film. On browsers that support
file sharing, **Share MP4** prepares the file. Choose **Share** to open your
device’s share sheet. If the cut or the film has changed, the previous file is
labeled **Download older MP4**. **Other cuts** lists earlier timelines and
which saved inputs differ. A script or take list change can include an unused
take. Finishing settings include effects, timing and cropping, even at the
same frame size. To keep work from an earlier timeline, choose **Update cut**
there before rendering. The earlier MP4 keeps its own review. **Publish**
opens the matching MP4 in Media Publish.

### Set the size and frame rate of a cut

The button beside the length of the cut shows what it exports at, for example
**1920×1080 · 24 fps**. Open it to choose the aspect, height and frame rate. The
player, the frame steps, trims and snapping follow the choice, and Undo takes it
back.

- A timeline takes each from the first clip that states it, such as a generated
  clip. A downloaded one often does not. Later edits, such as a new clip at the
  front, do not change them. When you remove the last clip, the next one gives
  them again, unless you chose them yourself.
- Film makes every cut at 24 fps, whatever rate its takes have. While Film
  still manages a cut, the panel only shows the values: set the size in
  **Project frame**, or choose **Duplicate** to give a copy its own. **Update
  cut** in Film replaces a size or rate that you chose in the timeline.
- Clips keep their lengths in seconds. At a new frame rate each cut moves to the
  nearest frame. A clip shorter than one frame still shows for one frame, which
  comes off the clip after it.
- After a change, the last MP4 is labeled **Download older MP4** until you
  render again.

Film cuts whose first take was not 24 fps used to export at the rate of that
take. Their last MP4 stays the current one until you edit the film, and its
releases stay open. To get one at 24 fps now, choose **Check or rebuild MP4** in
**Render & export**. The new file is then the current one.

### Start a new release

A new render starts its own release. While that release has no text or artwork,
**Use text and artwork from the last release** copies the posts, links, notes,
destinations, song, cover and thumbnail from the newest release of the same work
and chapter (or the same timeline), in any shape. Posted links, done marks and
built files stay with the older release. Review the copy before you post it.

The videos rendered from a film's cuts go to one media collection. The
collections that older cuts had stay. Deleting one deletes it on your other
machines too.

Preparing or rendering a cut uploads nothing. Publish the film yourself, then add
the release link to the project.

### Cut a marked range into the timeline

**Add to timeline** in the Video Timeline library places a whole take. To use
one moment of it:

1. Choose **Mark a range** on a take. It opens in the source monitor above the
   library. To start from a picture already in the cut, move the playhead there
   and choose **Match Frame**: the take behind it opens at the same frame, also
   for a slowed, reversed or held clip.
2. Find the moment. Play, step a frame or shuttle, then choose **Mark In** and
   **Mark Out**, or type both times. The range starts with the frame at In and
   ends before the frame at Out. Without marks it is the whole take.
3. Move the playhead in the cut to where the range must start.
4. Choose **Insert** to add the range and move later picture, or **Overwrite**
   to replace the picture there and keep the length of the cut. An overwrite
   must fit in what is left of the cut.
5. Check the change in length, the sync note and the pictures at each cut, then
   apply it or cancel. Undo takes the whole edit back in one step.

Overlays and audio tracks keep their time in both edits, unless they are
[attached to a clip](#keep-an-overlay-or-sound-with-a-clip). Attached ones move
with their clip, and the editor asks first when the edit takes away or divides
the picture they belong to. After an insert, move the others that belong to later
picture yourself. The take brings its own sound unless you choose
**Picture only**.

| Key | In the source monitor |
| --- | --- |
| J, K, L | Rewind, stop, play. Press J or L again to go faster |
| , and . | Previous and next frame |
| I, O | Mark In, Mark Out |
| Space | Play the source while the keyboard is in the monitor, else the cut |

The marks belong to one take, and opening another take clears them. They are not
saved and never change the take in Media History.

### Cut with the keyboard

These keys work in Video Timeline while no field or menu has the focus. A
focused ruler, playhead slider or trim handle keeps the arrows for itself; S, Q,
W and Space still work there. A focused slider or checkbox under **Effects**
keeps its keys: only Space still plays from a slider, and it ticks a checkbox.

| Key | In the cut |
| --- | --- |
| Left and Right, or , and . | One frame back or forward (Shift with an arrow: one second) |
| Up and Down | Previous or next cut |
| S | Split at the playhead |
| Q, W | Start here, End here |
| Space | Play or pause |

In the **In** and **Out** fields, Up and Down move the value by one frame of the
source file.

### Slip and roll a cut

Select a clip in Video Timeline to finish its cuts a frame at a time.

- **Slip source** keeps the shot's length, start, sound, look and effects, and
  moves which part of its file it shows. The offset counts frames of source
  footage at the cut's frame rate, so a retimed clip moves by a different time
  on screen. A later picture of a reversed clip is earlier in its file. An offset
  past either end of the file is refused.
- **Roll cut before** and **Roll cut after** move one cut. One clip grows and
  the other shortens by the same number of timeline frames, so the total length,
  later clips, music, sound effects and overlays keep their times. One that is
  attached to a rolled clip stays with its picture, and the editor asks first
  when the roll trims around it. Each clip's speed and direction is followed. A
  large offset stops at the tighter side, and the panel says which one.

Two pictures show the planned edit at the source times the render reads.
**Apply** saves it as one edit, and one Undo takes both clips back. **Cancel**,
Escape or choosing another clip discards it. If the timeline changes while the
panel is open, start over.

Timed glitches and shot text on the second clip of a roll move with their
pictures. The panel says when one falls outside a new length, or when fades are
shortened to fit. These are not offered or are refused, with the reason shown:

- slipping a still, or a clip whose source length is unknown
- rolling past a clip that holds its last frame (the clip after it can hold one)
- a roll that leaves a clip too short for a dissolve, wipe or fade through black

### Change the speed of a clip

Select a clip in Video Timeline to change how it plays.

- **Speed** counts frames a second around 24: 12 plays the clip at 1.5×, -12 at
  half speed. **Normal speed** puts it back.
- **Hold last frame (s)** keeps the last picture on screen for up to 30 seconds.
- **Reverse** plays the clip backwards, sound too. The player shows it without
  sound.
- **Mirror** flips the picture left to right. It is the only one of these for a
  still, whose **Hold (s)** sets its length.

Speed and hold change the length of the clip. Each is one edit, and one Undo
takes it back:

- Later clips move with the end of the clip.
- Text and timed glitches in the clip stay on their pictures at a new speed. What
  starts after the new end does not show, and is kept.
- Fades that no longer fit are shortened together.
- Something [attached to the clip](#keep-an-overlay-or-sound-with-a-clip) stays
  on the same moment of the footage. The editor asks first when its distance
  from the start of the clip changes. Other overlays and sounds keep their time.
- The playhead keeps its time, or stops at the end of a cut that got shorter.
- At a dissolve, a clip that is retimed, reversed or holding shows its picture at
  the cut instead of moving through it.

These edits change this timeline, not the film it came from. In Film, **Update
cut** refreshes the timeline from the film and replaces them.

### Change the effects of a clip

Select a clip or still in Video Timeline and open **Effects** in the inspector.
The controls are the ones in the shot editor.

- **Effect in** and **Effect out** put a glitch or a wipe over the cut before or
  after the clip, and **Into next shot** a dissolve or a fade through black. A
  cut plays one effect. When two are set on it, a line says which one does not
  play. A beat toggle plays as a cut, because a timeline has no beat grid.
- **In-shot effects** are glitches at a time inside the clip.
- **Film look** gives the clip its own look, or the look of the whole cut.
- **Text** draws words over the clip. Leave **Ends at (s)** empty to keep them
  until the cut. A designed title can be hidden or switched to the simple style
  here. Change its design in Film.

The player shows a change while you drag or type, and a paused playhead goes to
an effect that it does not show yet. Each change is one edit, and one Undo takes
it back. To remove an effect, choose **Off**, **Cut** or the look of the whole
cut, or use **Remove text** or the cross of an in-shot effect.

The last clip has no next clip, so it offers only a glitch at the end and a fade
to black. The first clip offers a glitch at the start. A clip with an effect has
a mark on its block, and the tooltip names its effects.

As with speed, these edits do not change the film, and **Update cut** replaces
them.

### Keep an overlay or sound with a clip

In Video Timeline, an overlay or sound is pinned to program time: moving or
trimming clips does not move it. To keep it with a clip, select it and choose
**Attach to clip at playhead**, or pick a **Clip** and choose **Attach to this
clip**. It stays where it is and from then on moves with that clip. PortOS
attaches nothing by itself, so the film's score and mix stay put. **Detach and
keep this time** pins it again. When you trim, split, retime or remove a clip
around something attached to it, or a move would put it outside the timeline,
the editor asks before it changes anything: stay with the clip, detach, or
remove it from the timeline. **Update cut** keeps attachments to the shots that
the film still has and names the ones it had to detach.

### Search the dialogue of a take

To find a spoken moment in a long take, open it in the source monitor and
choose **Search dialogue**.

- A take that has captions is searched at once. For any other take, choose
  **Attach caption file** and pick a UTF-8 `.srt` or `.vtt` file of up to 2 MB.
  The file stays in the browser tab, for this take only. It is not uploaded or
  saved, and opening another take removes it. PortOS does not transcribe the
  take.
- Type words in the order they are spoken. Case, punctuation and accents on
  Latin and Greek letters do not count. A phrase can run from one caption into
  the next, but not across a pause longer than 1.5 seconds. Whole words match,
  not parts of words. Chinese, Japanese, Thai and other text written without
  spaces matches by character.
- **Seek** moves the source to the match. **Mark range** also sets Source In
  and Out to the whole frames that hold the captions of the match, not only the
  words searched for. Neither changes the cut: place the range with **Insert**
  or **Overwrite**.
- A range that runs past the end of the take is clipped, and one that starts
  after it cannot be marked. Marking also waits until the length of the take is
  known.

A caption file with a time or a line that cannot be read is refused, with the
line to fix. This search does not change the screenplay or the SRT export of a
film.

### Fit music to cut

When a score is longer than the picture, a plain trim loses its ending. In Video
Timeline, select the audio track and choose **Fit music to cut**. PortOS listens
to the score on this machine and offers up to five places where whole beats can
leave its middle. The start and end you keep are not touched, and nothing is
stretched or repeated.

- **Fitted length** is the picture left after the track starts. **Keep start**
  and **Keep end** protect the opening and the ending, and **Join fade** sets
  the crossfade. Each change plans again.
- **Hear the join** plays three seconds on each side of the join. **Hear it all**
  plays the whole score. Switch between **Fitted** and **Original** to compare.
  Both play your original file, so nothing is written yet.
- **Apply** writes a new WAV to the music library and puts it on the track from
  its source offset 0. The track keeps its start, volume and fades. One **Undo**
  brings the original back, and the new file stays in the library. The WAV's
  comment tag records the source, ranges and join it was made from.
- A later trim or removal can leave the score ending away from the picture. The
  selected track then says how far, such as "Ends 3.2 s before the picture", and
  offers **Fit again**. It stays quiet within what a fit itself allows, and for
  a fitted track you have since trimmed by hand.

A fit ends up to half a second early and never more than one frame (1/24 s) late.
The written file is within 0.01 s of its plan. A join that removes whole bars is
rated **strong** when both sides match closely. One that shifts the bar is only
**fair**.

PortOS refuses, and says why, when the score is silent, has no steady beat, holds
no two places that sound alike, is five minutes or longer, or has no readable
length. It also refuses when the fit would run into the next audio track. Set
**Duration** and **Fade out** by hand in those cases.

### Suggested timeline edits

In Video Timeline, **Suggest edits** asks a model for changes to the cut. Write
what should change and press **Suggest edits**. That press makes one request to
the model named beside **Runs on**. **Show the exact prompt** shows the text
first and sends nothing. The model gets the names, times, trims, fades and
volumes in the timeline. It gets no picture and no sound.

The answer waits for your review and the timeline stays as it is. The panel
lists every edit and what else it reaches: overlays, audio tracks and scene looks
that now play over another picture or past the end, those that move with the clip
they are attached to, and cut effects that join another clip. A removed clip, or
removed part of a split clip, is listed as **Removed** with its name and where it
played in the original cut. Its file stays in the library. **Original** and
**Proposed** switch the preview between the two cuts at the same time. The same two buttons beside an edit play each cut from a
second before the edit to a second after it.

**Apply edits** makes all of them one edit of the timeline, and one Undo takes
them back. **Dismiss** removes the suggestion. If the cut changes first, also by
a rename or in another tab, the suggestion can no longer be applied and **Ask
again** makes a new request. Finished renders, Film versions and media files stay
as they are.

## Review and generate

A take is one still or clip filed under a shot. The first take that you have not
rejected is the one rehearsal and the cut use, marked **In cut**. **Approve** puts
the take on screen in the cut, whether it is a clip or a still. To only start the
next clip from a still, choose **Use as start frame** instead. **Use in cut**
brings back a take you approved earlier.

**From gallery** files a saved picture as a take of the open shot, and **Clip from
gallery** a clip from Media History. Nothing is uploaded or copied: the take uses
the same file.

One shot of a 3D or code-made film can be a take too. On the film's page in Code
Animation, open the shot, render its final and choose **Save to Media History**
under **Use this shot**. The film's other shots need no render. Then add the clip
with **Clip from gallery**. The take has **Open the 3D shot**. If you render that
shot again, the take says so, and **Use the new render** puts the new file in the
cut. The old take and the shot's settings stay.

Choices about takes save the script, with what you typed before them, and **Undo**
reverses the last one. If a save fails, **Save script** or your next edit tries
again. If you discard the unsaved script instead, the effects a split moved go back
to its shot. An edit is not saved over a script that changed elsewhere meanwhile. If
you then choose **Keep both**, the older version keeps the shot settings that go
with its script and your new version has those that go with yours. If a new version
was already made elsewhere, yours starts from that one's settings. Other settings
you changed meanwhile, on shots that both scripts have, then stay in your older
version only. If a shot setting is still waiting for **Retry**, choose that first.

Stills, clips and some voices cost money or quota. You choose the provider, and
the page shows what will be sent before you start. You can also render on your
own machine.

A clip or still on screen can be rendered again or edited. **Edit this clip**
sends it to a video edit model such as Gemini Omni with your instruction and any
cast, environment, object or gallery pictures you pick. **Edit this still** does
the same with an image model. A clip's motion can also be borrowed for a new
performance with a connected [Runway](../RUNWAY_MODELS.md) workspace. Each adds a
new take and leaves the original alone. The shot page offers the same two edits
beside **Shot editor**. See
[video generation](video-generation.md) for renderers.

An agent can upload a clip or still made in another app and file it under a shot
in one call; its skill has the command. Media History shows what the file was
made from.

### Suggestions you accept

**Project → Request review** has an agent look at the whole film and suggest
edits. An agent you are already talking to can add its own ideas to the same list;
ask it to suggest instead of change. Nothing in the film changes until you choose
**Accept edit**.

A suggestion can rewrite a passage of the script or change how one shot plays: its
speed, clip start, clip sound, look, effects, text or framing. Each setting shows
its old and new value. If you changed that setting after the suggestion was made,
**Accept edit** is refused and the shot stays as you left it. The editor's **Undo**
does not cover an accepted edit, so start a **New version** first if you want a way
back.

### Check the start stills

Swapping in another clip can leave the shot's old still in place, and the next
clip would render from it. In **Shots**, open **Render shots** and press **Check start stills**. Each
clip's first picture, read with the cut's trim, speed, reverse and framing, is
compared with the shot's still on this machine. Shots that differ, have no
still or cannot be read are listed for you to look at. Until PortOS restarts, the
next check reads only the shots whose take, still, trim, framing or files changed,
and any it could not read.

**Use clip picture as start** saves that picture to the gallery and lists it as
the shot's still, keeping the clip in the cut and every other take. **Keep this
start** records that the difference is intended. A changed take, still, trim or
framing asks you again.

### Review ingredients across shots

Open **Ingredients** next to **Stage** or choose it from the layout menu.
Use **Maximize Ingredients** in its header to fill the dock. **Restore Ingredients**
or Escape brings back the previous layout. Escape closes an open preview first.

Each clip or frame appears once, even when several shots share it. In
**All formats**, choose **Project** to see files close to the current aspect
ratio, or select a specific ratio. The filter allows 2% for rounded dimensions.
**Other** includes sizes outside the presets. **Unknown** includes files
without a measured size. Changing the filter leaves every take intact.

Filter by **Used**, **Unused**, **Unassigned**, tag or rating. Search for a name, a filename or a shot
number such as `#12`. Select a thumbnail to play the clip or inspect the frame.
The arrow keys step through matching files. Select a shot in the viewer to
open it on Stage.

**Used** follows the open draft’s selected pictures and credit artwork. An
alternate or an earlier version’s take can still be **Unused** in this draft.
**Unassigned** shows only files with no shot in the open draft. Even rejected
takes and unrated alternates count as attached.

Select a shot on the timeline. Choose **Use in shot** on a card or in its preview
to add the clip or frame and make it the approved take in the cut. The editor
reuses an existing take and keeps the previous one as an alternate. Undo reverses
the whole change. Clear a rejection in **Takes & Prompt** before reusing that take.

Give a file a thumbs up to keep it for consideration. A thumbs down moves it
to the **Cutting room floor**, where **Restore** clears the rating. The cut
stays intact. If a shot still uses a file on the floor, the panel flags it.

Ratings belong to this film across its versions. A shot’s own take review
and other films using the same file keep their separate decisions.

## Casting voices

In **Soundtrack → Voice lines**, a speaker whose name or alias matches a cast
member takes that character's voice, shown with **From Casting** under it. An
approved Voice Studio voice is used when the cast member belongs to a universe.
If it cannot speak here, the character's catalog voice is used and the page says
so. A voice chosen in the film always wins; **Use Casting voice** clears it.
Changing the cast voice marks the voice lines of speakers who use it out of date.

## When a line starts

The first spoken line of a shot starts with the shot, and each one after it
follows the line before. To start a line at another moment, open **Soundtrack →
Voice lines → Lines** and type its **Starts**, in seconds from the start of its
shot. A negative number starts it before its shot, over the shot before. Empty the
field to take the start away. It saves by itself and **Undo** reverses it.

PortOS keeps the start in the script, in brackets under the speaker:

```text
ANNA
(at +1.5s)
It is time.
```

You can also type it there. It needs a line of its own with the word `at`, the
seconds with at most three decimals and an `s`: `(at +1.5s)` or `(at -1.5s)`. Any
other line in brackets stays a direction for the actor.

It is never spoken, put in subtitles or sent in a shot's prompt. A line that
would start before the film starts at 0. When a line starts while an earlier one
still speaks, the report after **Render voice lines** says who overlaps and for how
long.

Lines keep their time in the film when you merge shots, move a cut or apply a
coverage plan: PortOS writes or changes the start of the lines in the shot whose
start moved. The voice lines then stay current and need no new render. A change of
**Shot length** that moves later lines puts the voice lines out of date. A longer
or shorter silent shot at the end does not, unless the end of the film had cut off
a line and the film is now longer.

Voice lines rendered by an older PortOS stay current until you merge shots or move
a cut. Render them once more then, and later edits keep them current. An older
PortOS that opens the film ignores the starts when it renders voice lines, and
calls voice lines rendered here out of date.

## Recorded voices and subtitles

Tick **Recorded, don't speak** under a speaker you record yourself, or voice with
ElevenLabs or a directed voice. **Render voice lines** leaves that speaker's lines
out. Add the audio as voiceover cues at their shots. An older PortOS that reads
the film cannot speak such a speaker and says the voice is not installed.

**Subtitles (.srt)** in the Shots panel covers every spoken line in the script.
A line is timed from the rendered Dialogue track, else from the take that speaks
it, else from a voiceover cue on its shot, else from its own start and the shot
itself, and the page says how many lines use the shot. A cue that names no line is
matched one per line in order; any other number of cues is one span the lines share
by length. Lines with a start of their own are matched with the cues from there on.
A long line is split into subtitles of at most two rows.

## Speak a line again

Film and Pipeline speech does not follow the voice assistant's **Speech rate**.
It is spoken at normal speed, unless an approved voice profile saves its own.
A line made earlier at another speed keeps it until you speak it again.

A catalog voice gives the same read for the same words. For a new read:

- **Voice lines:** open **Lines** and choose **Speak again** on one line. Only
  that line is spoken, and later renders keep the new read.
- **Cues:** choose **Speak again** on a cue made with a catalog voice. The
  earlier read stays in **Takes**.

The new read is a new file, so other films that use the old one do not change.

## When a spoken script line changes

A take spoken from one of the shot's script lines remembers that line. If you
later change it, the soundtrack track says **The script line changed since this
was spoken**, shows the new line and offers **Speak the new line**. **Dialogue is
current** in the Shots checklist stays open until the take matches again.

Text you edited before speaking, recordings, uploads and takes made before
PortOS kept the line never warn. Moving a line by splitting or merging shots does
not warn either.

## Direct narration or dialogue

In **Soundtrack → Cues**, choose **Direct voice** for narration or use a local voice for a dialogue cue. Select the performance engine, enter the spoken line and describe the delivery separately. Set up local models and save reference recordings in Voice Studio. Change the acting direction or seed to try another take. Audition it against the picture before using it. A directed take keeps its own audio file even if you repeat the line.

**Animate from voice** opens Video Gen in audio-to-video mode with the recording, the shot still when available, the film's source size and the whole shot's length. The finished clip returns to the shot as a take. A clip plays from the shot's first frame, so a voice that starts later gets that much silence in front, and Video Gen says so beside the file name. The recording is also padded with silence to the end of the shot.

- On the **Dialogue** track, select a shot with spoken lines first. Only that shot's part of the track is sent.
- A shot without its own SHOT note cannot receive a clip. Name it first.
- A cue that starts after its shot ends has no button.

Check the duration against the time remaining in the shot. Opening the editor does not submit a generation or change the cut.

## Balance a voiceover

Stop recording to review a new take. For a voiceover already in the film,
select its timeline row and choose **Touch up** beside **Gain**. Start with
**Normalize** if the voice is quiet. You can combine the three adjustments.

- **Normalize** aims for −16 LUFS. It leaves about 2 dB of peak headroom
  and adds at most 36 dB, so a take with a loud transient may stay quieter.
- **Clean up** reduces low rumble and sharp S sounds.
- **Even out speech** lifts softer syllables by up to 6 dB.

Switch between **Hear original** and **Hear edit**. Choose **Hear in film**
to check either version against the soundtrack. Saving an edit keeps the
original under **Takes** in **Soundtrack**. The adjustments preserve timing.

For a final balance, **Gain** goes up to +12 dB on voiceover and dialogue
tracks. Start at 0 dB after normalizing. Previewing a boost requires Web
Audio. Render the saved Film again to include the new mix.

## Waveforms on the timelines

The Film, Music Video and Video Timeline lanes draw the waveform of each placed
sound: audio beds, audio layers, and a clip's own soundtrack. It follows the
block's offset, trim, speed and reverse setting, and a held last frame draws as
silence. It shows the source file's signal, not its level in the mix, so it does
not promise that a sound will be heard.

A block also says when it is muted, silent, has no audio stream, is missing its
file, or could not be read. None of these stop editing. Waveforms load only for
the part of a timeline in view. Turn them off with **Waveforms** beside the zoom
control; the choice is remembered in this browser and is not saved with the cut.

## Effects in the Video Timeline player

The Video Timeline player draws the looks, dissolves, fades through black,
wipes, glitches and shot texts of the cut while you scrub and play. Each one
starts on the same frame as in the render, in the same order. The line under the
player names a beat toggle, which plays as a cut in the render too.

A dissolve shows held pictures here, as it does on the Stage: the picture the
next clip starts on comes in, then the picture the clip before it ended on goes
out. PortOS can take those pictures out of an MP4 only. A WebM or MOV clip comes
in with its stored picture, which is from the middle of the clip, and goes out
with it when you jump past the cut instead of playing through it. In the render a
clip keeps moving through the dissolve when its file has enough footage past the
cut.

On a slow machine, clear **Effects** beside the zoom control. It changes only the
player, and the choice is remembered in this browser.

## Review an exported cut

A good take does not prove the cut is good. Open a review on a prepared cut's
latest render and watch and listen to each required action and line. A review
belongs to that exact file, so render again and you start a new one. It changes
nothing and publishes nothing.

### Compare look

The **Compare look** tool measures a take's light and color against a target
still or take. It only reads and calls no model.

## Limits to know

- Rehearsal auditions are temporary until you keep them. Keep your original
  files outside the browser.
- Undo goes back 30 edits, newest first: edits of the script, and changes of a
  look, crop, speed, transition, effect, text, camera, 3D blocking or the project
  frame. **Reset shot**, **Clear camera keys**, leaving someone out of a shot and
  removing them from the cast also show a message with Undo. Redo
  makes undone ones again until you make another edit. The buttons are in the shot
  editor, the Film look panel and the Timeline toolbar, and on a phone beside the
  tabs. Their tooltip names the edit. The keys are
  Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z (also Ctrl+Y outside macOS). They also work
  while a list or checkbox has the focus, and always undo the newest step.
- An agent can shorten, split, join, move, add and remove shots as you do. An
  open Film page shows it at once, or a notice while you have unsaved script
  text. Undo does not reverse an agent's edits: open the version from before them
  instead.
- One drag of a slider is one step, and so are quick clicks on the same setting.
  Saved prompts, motion text, references and the soundtrack are not steps, nor is
  removing, discarding or relinking the blocking of a shot that is not in the
  script.
- **Save script** and deleting a take's file clear the script's edits from Undo.
  What you type after an edit blocks the Undo of it, until the next edit of a shot
  or take makes a step of it. Changes of settings stay until you open another version
  or another page changes the settings while yours are saving. Undo leaves a
  setting alone when something else changed it since, and steps over changes of
  shots that are no longer in the script. The 3D blocking of a shot comes back
  whole or not at all, at its time in the film when a cut moved since.
- In the Video Timeline, Undo and Redo go back and forth over 30 edits of the
  cut, saved ones too, including removal of the **Film Look** and a change of its
  size or frame rate. **Update cut** in
  Film, or a save from another tab, clears both.
- **Suggest edits** can move, trim, split and remove clips, and change their
  volume and fades. It cannot add or replace a clip, or change overlays, audio
  tracks, looks and effects. One edit that breaks a rule, such as a trim past the
  end of its source or the removal of every clip, rejects the whole answer. So
  does one that cuts out or removes the moment an overlay or sound is attached
  to: detach it first, or ask for edits that keep that moment.
- Suggested edits need an API provider, or a command-line provider that can run
  without tools. PortOS sends no second request when an answer cannot be used.
- The newest five suggestions of a timeline are kept, only on this machine.
- The preview of suggested edits shows the cut without its effects, and names the
  ones that only the render shows.
- After **Update cut**, the last MP4 still shows the cut before the update. Film
  marks it **Open older render** and offers **Render** until the new cut is
  rendered.
- A shot you remove, or merge into its neighbor, leaves its looks, blocking and
  render jobs under its old name until you choose **Remove them**. The name is
  not used again.
- The changed-shots count under **Project** leaves out alternate takes, prompts
  and camera directions. It counts what you would see or hear in the cut.
- **Follow shots** keeps a full-length score or effects mix in step when you
  move, trim or remove shots. Every shot needs a shot note. A new shot, or the
  added end of a longer one, is silent. Your file is never changed. Each version
  has its own setting, and a take you switch to starts without it.
- One clip batch queues at most 40 shots.
- A clip from Grok is 6, 10 or 15 seconds long. A shot longer than 15 seconds is
  skipped, so split it.
- A clip shorter than its shot blocks the cut unless you hold its last frame.
  A hold covers 30 seconds at most.
- A dissolve plays half its length on each side of the cut. In the MP4 a clip
  keeps moving through it when its file has enough footage past the cut. A still,
  a clip without that footage, and one that is retimed, reversed or holding its
  last frame show their picture at the cut instead. The Stage always shows held
  pictures. Wipes fit inside the incoming shot and need no spare footage.
- The editable timeline export leaves out looks, fades and other effects.
- A save refuses an unknown key in an effect, and a text that ends before it
  starts, and names the field. An in-shot effect set past the end of its shot is
  kept but not drawn.
- A rendered cut keeps a note for each effect its MP4 does not draw (a beat
  toggle, an effect past the end of its shot), naming the shot by id. The film's
  list of cuts returns the notes with the latest render.
- Comparing two versions names the shot settings that changed.
- A soundtrack upload is at most 256 MB, and a track keeps up to 24 alternative
  takes. A development file is at most 512 MiB.

## Keep a production folder with the film

Compress the folder as a ZIP and choose **Development → Import**. Use **Other**
for a mix of scripts, sound, source footage and review files. Each upload can
be up to 512 MiB. Choose **Add version** to keep an earlier copy available.

Use **Download ZIP** on the version you want to inspect. PortOS stores the
archive intact. For playback inside the editor, import an MP4 or an HTML
viewer with its own embedded media. Development files stay on this machine,
including when you export a Film bundle.

## What travels between machines

Syncing Writers Room works to another of your machines moves the work: its
versions, script, take notes, soundtrack choices, shot settings, blocking,
ingredient ratings, release link, poster choice and links to a mood board or universe.

It does not move media. A full-sync peer also copies your images, videos and
audio. Other peers see the choices with the files missing.

Update both machines. An older install refuses a newer work until you update it.

These stay on the machine where you made them:

- files in the **Development** panel
- prepared timelines and their renders' reviews
- continuity facts
- shot test results and spend totals
- motion-borrowing records and generated audio you have not attached

To move a film by hand, export a bundle. See [what a bundle carries and leaves
out](daw-bundles.md#what-a-bundle-carries-and-leaves-out).

## More

- [portos-film skill](../../.agents/skills/portos-film/SKILL.md): drive a film
  through the API, including refusals.
- [Plan coverage](../../.agents/skills/portos-plan-coverage/SKILL.md),
  [export review](../../.agents/skills/portos-review-cut/SKILL.md) and
  [look development](../../.agents/skills/portos-look-development/SKILL.md).
- [Film implementation map](../internal/film-implementation.md) for maintainers.
- [Blender models](blender-models.md) and [Vivix models](../VIVIX_MODELS.md).
