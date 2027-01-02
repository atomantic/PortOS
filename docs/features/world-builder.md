# World Builder

## Assets

**World Builder** opens each world on **Assets**. Name a world, then choose
**Add** under Cast, Objects or Places. Give the item a name and describe it,
drop or paste a picture, or choose a file. Press Enter to save and add the next
item. You can give a real size in meters or search for something you already
have. **Suggest cast, objects and places** proposes items from your description.
Each item and its pictures live in the catalog. Removing it from a world keeps
the original.

Choose **Make the model** to fill in the missing steps. PortOS draws a front
view from the picture or description, matches the side and back to it, then
makes depth and normal maps. The maps stay out of Media History and pickers.
If you gave no size, the reviewing AI estimates one. Blender builds the model
and checks the result. **Make all models** works through eligible items, two at
a time. Leave an item out under **More**. Work continues when you close the
page. After a stop, error or restart, choose **Make the model** again to
continue from the saved steps. **Activity** shows what happened.

Open an item to compare its views and model, replace or redraw a view, correct
the size and read the check's suggestions. To change a finished model, say what
should be different under **What should change?** The modeler edits the model
there is, sees pictures of it before and after, and keeps the rest, movement
included. The model you have stays in use until the changed one is ready. A
model that passed the build can go into a scene even with suggestions. **More**
also lets you make a new model from the pictures, reuse a published one or add
movement with **Make it move**. A person learns to walk, sit, reach and carry.
An animal without hands gets its own way of moving, and any item can have
actions of its own, such as talk. Create › 3D lists the worlds using a model.

## Scene

**Scene** brings the models together in a Code Animation film. Say where things
should be and choose **Arrange the scene**, then say what should happen and
choose **Animate**. Things can lie, lean or stand upside down, and cast can lie
down and get up. After each step PortOS renders the scene, checks the pictures
and corrects what it can. **Use the suggestions** puts what is left into the
field for the next try. **Change times or remove parts** edits what happens by
hand and at once, to put a movement on a beat of the music. A script does the
same with `PUT /api/world-builder/projects/:id/scene/beats`.

**Move things by hand** changes where the models stand without any AI: drag them
on a map seen from above, step them with the arrow keys, or type the numbers. A
spot that belongs to a model, such as the seat of a chair, moves with it. What
is wrong with a place, such as two things passing through each other, shows
beside the model and does not stop you from saving it. A model you take out is
put back where it stood last. What you placed or took out by hand stays that way
when PortOS arranges the scene again or brings new models in, unless your words
ask to change it or what it stands on. A script sends every placed model
(`slug`, `position`, `rotationDeg` and an optional `tip`) to
`PUT /api/world-builder/projects/:id/scene/placements`; one left out is not placed.

A scene is a room, or it is **Outdoors**: open sky, and land that carries on the
edge of the place model out to the horizon. The first arrangement decides from
your pictures, and you can switch it. In both, everything stands on the floor
or ground of the place model, however high that is where it stands.

## Camera and light

The film follows what happens by itself: it opens wide, stays with whoever does
something and closes in on whoever talks. **Camera and light** lists those shots
to change, takes a description too, and has the light and lamps. A shot of
someone or something finds a side with a clear view, stays on it while they
move, and fills the frame whatever their size. Outdoors, a shot from afar shows
the whole place up to the horizon. The film gets longer when you save a shot
near or past its end, and never shorter. With a soundtrack its length is fixed,
and a shot that starts after the soundtrack ends is not saved. **Make a preview** renders the film and
plays it on the Scene page. **Make the final video** renders it in full size as
one video to download. Media History keeps it too, so a shot of a music video
can use it. The film's own page adds sound, and saves
[one finished shot for Film](film.md#review-and-generate). Share an asset pack ZIP
(`world-manifest.json` and GLBs), a film bundle or a Music Video.

## Settings

In **Settings**, link a universe or mood board to copy its style and choose how
to make pictures. Local depth still needs an image service for views and
normal maps. **Who does the work** shows the AI assigned to each job.
A world can use your previous choice, the active provider or individual
assignments. If a job has no suitable AI, choose one before starting.
