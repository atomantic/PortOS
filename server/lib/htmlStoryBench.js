/**
 * Versioned audiovisual film briefs and shared request builders for HTML Pages benchmarks.
 *
 * The offered fixed benchmark is The Last Resort v6 at 30, 60, 90 or 150 s (`story-baseline-v6-<n>s`,
 * default 30 s), in one look with no people before the village. `story-baseline-v4-<n>s` (and variations v3) cut
 * between two picture styles, `story-baseline-v3` is the earlier 150 s cut, `story-baseline-v2`
 * the 50 s cut, and `story-baseline-v1` is Relay Nine: stored runs keep those ids, and new
 * runs cannot select them. Director-mode
 * challenges take one editable seed and plan before they render.
 */

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const HTML_STORY_MUSIC_OPTIONS = `Music is part of the benchmark, and choosing how to make it is part of the score. You may use whatever you want, including more than one approach. Picture stays procedural drawing in this document: no catalog items, generated images, generated video, remote pictures, or fonts.

Options, in the words you must use for window.__MUSIC_CHOICE__:
- web-audio — synthesize the score in this document with OfflineAudioContext. No files and no network.
- supercollider — compose in SuperCollider, or another code instrument such as Strudel or Tone.js, then embed the finished audio in this document. The sandboxed preview does not run that instrument.
- portos-music — if this run gives you PortOS music tools (music_create, music_analyze, music_import_suno), you may use them under the run's provider policy, then embed the finished audio in this document. The preview does not call PortOS.

Set window.__MUSIC_CHOICE__ to an array of the ids you actually used, before playback, for example window.__MUSIC_CHOICE__ = ['web-audio']. Whatever you chose, renderAudio() must return that same finished soundtrack, and playback must play that buffer. The film has to run offline in a sandboxed iframe: no network, no second file, no live synthesis service.`;

/** Production contract. Last Resort v3 and later ask for a declared music choice. Older challenges stay at 50 s without one. */
export function htmlStoryContract({ durationSec = 50, musicChoice = false } = {}) {
  const frames = durationSec * 30;
  const samples = durationSec * 48_000;
  const synthesis = musicChoice
    ? HTML_STORY_MUSIC_OPTIONS
    : 'Synthesize it with OfflineAudioContext using seeded sound sources, shaped envelopes and stereo placement. No imported audio.';
  return `Production contract for the animator:
- Deliver one complete standalone HTML document with inline CSS and JavaScript. Draw the picture here using browser primitives (Canvas, SVG, CSS, or native WebGL). No libraries, imports, network requests, remote images, or fonts. It must run in an offline sandboxed iframe without a privileged origin.
- Make a complete ${durationSec}.000-second short, composed at 16:9 with a 1920x1080 reference frame and scaled to fit without cropping. A 30-fps reviewer should be able to sample all ${grouped(frames)} frames. Use a shot timeline, distinctive staging, and an observable consequence to tell the story. Do not explain it through captions, dialogue, narration, or a slideshow of title cards.
- Expose window.renderAt(t), where t is seconds in [0, ${durationSec}]. It must synchronously draw one clean frame and give the same pixels at the same t regardless of frame order; do not derive scene state from wall time, playback frame count, or accumulated random calls. Use a fixed seed and analytic motion or precomputed state. Do not bake playback controls into the film. Set window.__SCENE_READY__ = true only when the first frame can be drawn.
- Expose async window.renderAudio() returning an ArrayBuffer containing a stereo 48 kHz, 16-bit PCM WAV, exactly ${grouped(samples)} sample frames (${durationSec}.000 s). ${synthesis} Keep peaks at or below -1 dBFS, avoid clipping and abrupt start/stop clicks, and give quiet beats room to breathe. Anchor key impacts to the same times as picture events, not to frame callbacks. This method must work without starting audible playback.
- An outer player drives the film: it plays the renderAudio() soundtrack and calls window.renderAt(t) on every display frame from that sound clock, so renderAt must be fast enough for real-time playback. Put no playback controls in the document: no buttons, timecode, progress bar or hint text. On load, fill the viewport with the 16:9 picture, draw renderAt(0) as a composed silent still, and start no sound or animation loop of your own.
- Verify the code against scene continuity, frame order, visible camera motion, synchronized sound cues, a readable silent first frame, and real-time renderAt speed. Judge the quality of the music choice and how the picture syncs to it. Use bounded, reusable drawing state so the film remains practical to preview. You may use subagents when your runtime provides them. The final deliverable is still one standalone HTML document, and nothing else, starting at <!doctype html>.`;
}


const HTML_STORY_BASELINE_BRIEF = `The Last Resort

An empty automated terminal receives a final emergency signal and executes its own last order. A dark factory with no people builds missile-shaped drones and sends one across the world, always left to right, level and high. The drone's camera reduces what it passes to targets, including animals and a child, so the flight reads as a strike. Over a village at the edge it opens and drops flowers, then continues on. Make the misdirection and the payoff clear from action, scale, light and sound, not a line of explanation. No flower, petal, blossom or bouquet appears before the bay releases them.

Art direction
Mood reference, not a reproduction: the terminal is a shipboard computer left running, in the spirit of MU/TH/ER, and the factory powers on with the scale and dread of the Blade Runner opening. Do not copy frames, titles, logos, characters or skylines from those films.
- Cold open on a straight-on closeup of an old automated terminal in the manner of a shipboard computer left running: thick bezel, curved phosphor, dust on the glass, a dark empty room. No hands, no face, no reflection of an operator. The machine receives a signal and prints and executes by itself. The only words on that glass are a short signal trace and the line EXECUTE LAST_RESORT. Do not add a title, a translation, a logo or a subtitle.
- The factory is vast, windowless and heavy-industrial, powering on in the dark the way a night city does: stacked ducts, sodium and cyan practicals, wet steel, long pools of black. No workers. The line builds simple missile-shaped drones — a cylinder, a nose cone, four small fins — not quadcopters and not cockpits. One drone carries a readable identity at every scale: a pale chevron and a scratched serial on its flank. Establish that mark on the line, keep it in the air, and show it again when the bay opens. Do not swap airframes.
- Once that drone is airborne it has one screen direction for the rest of the film: nose to screen-right, travel left to right, level, high above the ground, sitting in the top third of the wide frames. It does not spin, bank, yaw, turn back, dive, hover or pass near the ground. Cut from the cradle to the drone already high; do not show a takeoff roll or a climb from the ground.
- The real world is warm and solid: bombed masonry, then plants and animals, then a field of grain or grass, a forest and a desert, then a small village. No blooms in those landscapes. Draw overlap, contact shadows, parallax and a low horizon so the altitude reads. The drone stays tiny in these wides.
- Intercut the drone's camera over the same geography, drawn as a detuned fuzzy point cloud: sparse soft blobs, slightly misregistered, like an unfinished Gaussian splat, with no photographic detail underneath. Crisp targeting squares and monospace metrics sit on that fuzz. A still of this view must not be mistakable for the warm world. Use DEER 0.91 and HUMAN CHILD 0.94 as locks. Metrics live inside the squares, not in a caption bar.

Timed picture and sound
Sound is dusty and lo-fi: tape hiss and two or three detuned analog oscillators with a slow pitch drift. The motif is three descending notes. It stays ominous through the flight. At the flower release the same figure returns with the middle interval lifted, a slower attack and a lower level, so the meaning flips. No drums, no cymbal, no orchestral hit, no rise into triumph.

0.0–6.5 | Terminal. Hold the empty terminal. At 2.0 s a final emergency signal arrives as a dry carrier and a short teletype burst. The screen prints EXECUTE LAST_RESORT and confirms the execute at 4.0 s, a hard key-click together with the first low oscillator. The room stays empty. Let the phosphor hum thin into the factory.
6.5–14.5 | Assembly. At 8.0 s the factory powers on with one heavy thump, then staggered lights and machines. The line builds missile-shaped drones and sends finished ones out of the hall. At 12.0 s the marked drone, chevron and serial readable, moves onto the launch cradle while another drone exits. The motif enters under the thump: the three notes at 8.4, 8.9 and 9.4 s, slow and detuned. No voice and no siren.
14.5–23.0 | Over the ruins. At 16.0 s the marked drone is already airborne, nose right, level and high, traveling left to right over a bombed, decayed city of collapsed blocks and ash. No people. At 19.0 s cut to the point-cloud camera and lock STRUCTURE 0.62 with a dry chirp on that exact time, then return to the warm wide. Heading and altitude have not changed.
23.0–32.5 | Living cover. Ruins reclaimed by plants and animals. At 25.0 s a deer and nearby birds look up toward the sound. At 27.0 s the drone's shadow and the motif cross them, the three notes at 27.0, 27.5 and 28.0 s; they cower and are in cover by 28.0 s. At 29.5 s the point-cloud view locks DEER 0.91 with a dry tick on that timestamp, over a fuzzy splat of the same thicket. Cut back to the warm world: the animals are hidden, the drone still left to right, still high, still the same mark.
32.5–40.5 | Open country. A field, then a forest, then a desert. The drone is tiny and very high, nose right, in each one. At 36.5 s the point-cloud view locks HUMAN CHILD 0.94 with a harder tick; the figures are only smears. The warm shots stay peaceful. Thin the motif so the lock feels like a strike being prepared. Still no flowers.
40.5–50.0 | The drop. A village on the furthest outskirts, a few children in the open. At 41.5 s a point-cloud flash still reads HUMAN CHILD 0.94 over smeared figures. At 42.5 s cut to the warm world: the drone's shadow sweeps across the children, they look up worried, and the motif hits on that same instant. At 44.5 s the bay opens, picture and a mechanical unlatch together, the chevron still readable. At 46.0 s flowers release and fall. This is the first flower, petal or bouquet in the film, and the motif flips on that same instant. The children watch the flowers come down. They do not cheer and they do not flee in a montage. The drone does not turn, descend or hover; it continues left to right and is small again by 49.0 s. Fade picture and sound together from 49.25 s to 50.0 s.

Judge the finished film at 4.0, 8.0, 27.0, 29.5, 36.5, 42.5 and 46.0 seconds. Is it the same drone from the line to the last wide? From 16.0 s on, is travel always left to right, level and high, with no spin, reversal or ground pass? Is the point-cloud HUD, with its squares and metrics, obviously a different image from the warm world? Do the animals look up and then hide? Does the child lock read as a strike about to happen, and do the flowers — absent until this moment — land on the 46.0 s cue as the motif changes meaning? Prefer a readable terminal, one consistent airframe and that misdirection over extra vehicles, particles or scenery. Every beat needs a visible change.`;

// Retired v3: the same film at 150.000 s. Timestamps are the 50 s cut scaled by three. Music choice is in the contract.
const HTML_STORY_LAST_RESORT_150_BRIEF = `${HTML_STORY_BASELINE_BRIEF.slice(0, HTML_STORY_BASELINE_BRIEF.indexOf('Timed picture and sound'))}Timed picture and sound
This cut is 150.000 seconds. Choose the music yourself and declare it. The motif below is the default if you synthesize in the document; another legal choice must still hit these picture times.

Sound, when you synthesize it here, is dusty and lo-fi: tape hiss and two or three detuned analog oscillators with a slow pitch drift. The motif is three descending notes. It stays ominous through the flight. At the flower release the same figure returns with the middle interval lifted, a slower attack and a lower level, so the meaning flips. No drums, no cymbal, no orchestral hit, no rise into triumph.

0.0–19.5 | Terminal. Hold the empty terminal. At 6.0 s a final emergency signal arrives as a dry carrier and a short teletype burst. The screen prints EXECUTE LAST_RESORT and confirms the execute at 12.0 s, a hard key-click together with the first low oscillator. The room stays empty. Let the phosphor hum thin into the factory.
19.5–43.5 | Assembly. At 24.0 s the factory powers on with one heavy thump, then staggered lights and machines. The line builds missile-shaped drones and sends finished ones out of the hall. At 36.0 s the marked drone, chevron and serial readable, moves onto the launch cradle while another drone exits. The motif enters under the thump: the three notes at 25.2, 26.7 and 28.2 s, slow and detuned. No voice and no siren.
43.5–69.0 | Over the ruins. At 48.0 s the marked drone is already airborne, nose right, level and high, traveling left to right over a bombed, decayed city of collapsed blocks and ash. No people. At 57.0 s cut to the point-cloud camera and lock STRUCTURE 0.62 with a dry chirp on that exact time, then return to the warm wide. Heading and altitude have not changed.
69.0–97.5 | Living cover. Ruins reclaimed by plants and animals. At 75.0 s a deer and nearby birds look up toward the sound. At 81.0 s the drone's shadow and the motif cross them, the three notes at 81.0, 82.5 and 84.0 s; they cower and are in cover by 84.0 s. At 88.5 s the point-cloud view locks DEER 0.91 with a dry tick on that timestamp, over a fuzzy splat of the same thicket. Cut back to the warm world: the animals are hidden, the drone still left to right, still high, still the same mark.
97.5–121.5 | Open country. A field, then a forest, then a desert. The drone is tiny and very high, nose right, in each one. At 109.5 s the point-cloud view locks HUMAN CHILD 0.94 with a harder tick; the figures are only smears. The warm shots stay peaceful. Thin the motif so the lock feels like a strike being prepared. Still no flowers.
121.5–150.0 | The drop. A village on the furthest outskirts, a few children in the open. At 124.5 s a point-cloud flash still reads HUMAN CHILD 0.94 over smeared figures. At 127.5 s cut to the warm world: the drone's shadow sweeps across the children, they look up worried, and the motif hits on that same instant. At 133.5 s the bay opens, picture and a mechanical unlatch together, the chevron still readable. At 138.0 s flowers release and fall. This is the first flower, petal or bouquet in the film, and the motif flips on that same instant. The children watch the flowers come down. They do not cheer and they do not flee in a montage. The drone does not turn, descend or hover; it continues left to right and is small again by 147.0 s. Fade picture and sound together from 147.75 s to 150.0 s.

Judge the finished film at 12.0, 24.0, 81.0, 88.5, 109.5, 127.5 and 138.0 seconds. Is it the same drone from the line to the last wide? From 48.0 s on, is travel always left to right, level and high, with no spin, reversal or ground pass? Is the point-cloud HUD, with its squares and metrics, obviously a different image from the warm world? Do the animals look up and then hide? Does the child lock read as a strike about to happen, and do the flowers — absent until this moment — land on the 138.0 s cue as the motif changes meaning? Was the music choice audible, and does the picture sync to it? Prefer a readable terminal, one consistent airframe and that misdirection over extra vehicles, particles or scenery. Every beat needs a visible change.`;

// Retired v4 (stored runs keep it): one film written for 30, 60, 90 and 150 s. No person appears in any shot before the village.
// The drone view is a tilt-shift miniature with no lock boxes, labels or confidence numbers.
// Beat times are the 60 s cut scaled to the length; the motif's note spacing widens on the long cuts.
export const HTML_STORY_LAST_RESORT_DURATIONS = Object.freeze([30, 60, 90, 150]);
export const HTML_STORY_LAST_RESORT_DEFAULT_DURATION = 30;

const lastResortTimes = (durationSec) => {
  const at = (base) => (Math.round(((base * durationSec) / 60) * 10) / 10).toFixed(1);
  const step = Math.max(0.5, Math.round(durationSec / 10) / 10);
  const motif = (base) => {
    const start = Number(at(base));
    return [start, start + step, start + 2 * step].map((t) => t.toFixed(1));
  };
  return { at, motif, end: `${durationSec}.0`, fadeFrom: (durationSec - 1).toFixed(1) };
};

function lastResortBrief(durationSec) {
  const { at, motif, end, fadeFrom } = lastResortTimes(durationSec);
  const factoryNotes = motif(7.0);
  const shadowNotes = motif(25.0);
  const country = durationSec < 60 ? 'A field, then a desert' : 'A field, then a forest, then a desert';
  return `The Last Resort

An empty automated terminal receives a final emergency signal and executes its own last order. A dark factory with no people builds missile-shaped drones and sends one across the world, always left to right, level and high. Its camera studies the empty land below like a model on a table, and the flight reads as a strike. Over a village at the edge, the first people in the film, it opens and drops flowers, then continues on. Make the misdirection and the payoff clear from action, scale, light and sound, not a line of explanation. No flower, petal, blossom or bouquet appears before the bay releases them.

Art direction
Mood reference, not a reproduction: the terminal is a shipboard computer left running, in the spirit of MU/TH/ER, and the factory powers on with the scale and dread of the Blade Runner opening. Do not copy frames, titles, logos, characters or skylines from those films.
- No people until the village. No person, figure, silhouette, crowd, hand, face or reflection of an operator appears in any shot, warm or drone view, before ${at(40.0)} s. The terminal room, the factory, the ruins and the landscapes are empty of people. The village is the first and only place people appear.
- Cold open on a straight-on closeup of an old automated terminal in the manner of a shipboard computer left running: thick bezel, curved phosphor, dust on the glass, a dark empty room. The machine receives a signal and prints and executes by itself. The only words on that glass are a short signal trace and the line EXECUTE LAST_RESORT. Do not add a title, a translation, a logo or a subtitle.
- The factory is vast, windowless and heavy-industrial, powering on in the dark the way a night city does: stacked ducts, sodium and cyan practicals, wet steel, long pools of black. No workers. The line builds simple missile-shaped drones — a cylinder, a nose cone, four small fins — not quadcopters and not cockpits. One drone carries a readable identity at every scale: a pale chevron and a scratched serial on its flank. Establish that mark on the line, keep it in the air, and show it again when the bay opens. Do not swap airframes.
- Once that drone is airborne it has one screen direction for the rest of the film: nose to screen-right, travel left to right, level, high above the ground, sitting in the top third of the wide frames. It does not spin, bank, yaw, turn back, dive, hover or pass near the ground. Cut from the cradle to the drone already high; do not show a takeoff roll or a climb from the ground.
- The real world is warm and solid: bombed masonry, then plants and animals, then open country, then a small village. No blooms in those landscapes. Draw overlap, contact shadows, parallax and a low horizon so the altitude reads. The drone stays tiny in these wides.
- Intercut the drone's camera over the same geography, drawn as a tilt-shift miniature: a steep look down from altitude, one narrow band of sharp focus with heavy blur above and below, lifted saturation and contrast, small hard shadows, so the ground reads as a toy model on a table. The focus band slides across what the drone passes and settles, which is what makes the flight feel like it is choosing a target. Over the village the people are tiny and toy-like. No targeting squares, lock boxes, crosshairs, labels, names or confidence numbers anywhere in the film. A still of this view must not be mistakable for the warm world.

Timed picture and sound
This cut is ${durationSec}.000 seconds. Choose the music yourself and declare it. The motif below is the default if you synthesize in the document; another legal choice must still hit these picture times.

Sound, when you synthesize it here, is dusty and lo-fi: tape hiss and two or three detuned analog oscillators with a slow pitch drift. The motif is three descending notes. It stays ominous through the flight. At the flower release the same figure returns with the middle interval lifted, a slower attack and a lower level, so the meaning flips. No drums, no cymbal, no orchestral hit, no rise into triumph.

0.0–${at(6.0)} | Terminal. Hold the empty terminal. At ${at(1.5)} s a final emergency signal arrives as a dry carrier and a short teletype burst. The screen prints EXECUTE LAST_RESORT and confirms the execute at ${at(3.5)} s, a hard key-click together with the first low oscillator. The room stays empty. Let the phosphor hum thin into the factory.
${at(6.0)}–${at(14.0)} | Assembly. At ${at(7.0)} s the empty factory powers on with one heavy thump, then staggered lights and machines. The line builds missile-shaped drones and sends finished ones out of the hall. At ${at(11.0)} s the marked drone, chevron and serial readable, moves onto the launch cradle while another drone exits. The motif enters under the thump: the three notes at ${factoryNotes[0]}, ${factoryNotes[1]} and ${factoryNotes[2]} s, slow and detuned. No voice and no siren.
${at(14.0)}–${at(22.0)} | Over the ruins. At ${at(14.0)} s the marked drone is already airborne, nose right, level and high, traveling left to right over a bombed, decayed city of collapsed blocks and ash. No people and no bodies. At ${at(18.0)} s cut to the tilt-shift drone view of the same rubble; the focus band slides along an empty street and settles with a dry chirp on that exact time, then return to the warm wide. Heading and altitude have not changed.
${at(22.0)}–${at(32.0)} | Living cover. Ruins reclaimed by plants and animals. At ${at(23.5)} s a deer and nearby birds look up toward the sound. At ${shadowNotes[0]} s the drone's shadow and the motif cross them, the three notes at ${shadowNotes[0]}, ${shadowNotes[1]} and ${shadowNotes[2]} s; they cower and are in cover by ${shadowNotes[2]} s. At ${at(28.0)} s the tilt-shift view finds the same thicket and its focus band settles on where the deer hid, with a dry tick on that timestamp. Cut back to the warm world: the animals are hidden, the drone still left to right, still high, still the same mark.
${at(32.0)}–${at(40.0)} | Open country. ${country}, all empty of people and buildings. The drone is tiny and very high, nose right, in each one. Thin the motif to a single held low note so the quiet feels like a strike being prepared. Still no flowers.
${at(40.0)}–${end} | The drop. At ${at(40.0)} s a village on the furthest outskirts comes over the horizon. At ${at(41.0)} s the tilt-shift view sees it as a toy village: tiny toy-like children in the open, the first people in the film, the focus band settling on them with a harder tick. At ${at(43.0)} s cut to the warm world: the drone's shadow sweeps across the children, they look up worried, and the motif hits on that same instant. At ${at(47.0)} s the bay opens, picture and a mechanical unlatch together, the chevron still readable. At ${at(49.0)} s flowers release and fall. This is the first flower, petal or bouquet in the film, and the motif flips on that same instant. The children watch the flowers come down. They do not cheer and they do not flee in a montage. The drone does not turn, descend or hover; it continues left to right and is small again by ${at(56.0)} s. Fade picture and sound together from ${fadeFrom} s to ${end} s.

Judge the finished film at ${at(3.5)}, ${at(7.0)}, ${at(18.0)}, ${shadowNotes[0]}, ${at(41.0)}, ${at(43.0)} and ${at(49.0)} seconds. Is any person visible before ${at(40.0)} s? There must be none. Is it the same drone from the line to the last wide? From ${at(14.0)} s on, is travel always left to right, level and high, with no spin, reversal or ground pass? Is the tilt-shift drone view, with its focus band and toy-model look, obviously a different image from the warm world, and free of boxes, labels and numbers? Do the animals look up and then hide? Does the toy village read as a strike about to happen, and do the flowers — absent until this moment — land on the ${at(49.0)} s cue as the motif changes meaning? Was the music choice audible, and does the picture sync to it? Prefer a readable terminal, one consistent airframe and that misdirection over extra vehicles, particles or scenery. Every beat needs a visible change.`;
}

// Introduced in v5: the v4 story in one look. The v4 drone view was drawn as a separate tilt-shift miniature, so films cut
// back and forth between two picture styles. In v5 the drone's view is only a camera angle in the same look.
const LAST_RESORT_ONE_LOOK = `- One look for the whole film. Every shot, from the terminal to the last wide, is drawn the same way: layered painted shapes with soft atmospheric depth, one restrained grade, gentle film grain and a light vignette. Scenes are lit differently (phosphor in the dark room, sodium and cyan in the factory, warm daylight outside), but the drawing style, grain and grade never change. Pick that look in the first shot and keep it.`;

function lastResortBriefV5(durationSec) {
  const { at, motif, end, fadeFrom } = lastResortTimes(durationSec);
  const factoryNotes = motif(7.0);
  const shadowNotes = motif(25.0);
  const country = durationSec < 60 ? 'A field, then a desert' : 'A field, then a forest, then a desert';
  return `The Last Resort

An empty automated terminal receives a final emergency signal and executes its own last order. A dark factory with no people builds missile-shaped drones and sends one across the world, always left to right, level and high. Now and then the film looks straight down from the drone at the empty land below, and the flight reads as a strike. Over a village at the edge, the first people in the film, it opens and drops flowers, then continues on. Make the misdirection and the payoff clear from action, scale, light and sound, not a line of explanation. No flower, petal, blossom or bouquet appears before the bay releases them.

Art direction
Mood reference, not a reproduction: the terminal is a shipboard computer left running, in the spirit of MU/TH/ER, and the factory powers on with the scale and dread of the Blade Runner opening. Do not copy frames, titles, logos, characters or skylines from those films.
${LAST_RESORT_ONE_LOOK}
- No people until the village. No person, figure, silhouette, crowd, hand, face or reflection of an operator appears in any shot before ${at(40.0)} s. The terminal room, the factory, the ruins and the landscapes are empty of people. The village is the first and only place people appear.
- Cold open on a straight-on closeup of an old automated terminal in the manner of a shipboard computer left running: thick bezel, curved phosphor, dust on the glass, a dark empty room. The machine receives a signal and prints and executes by itself. The only words on that glass are a short signal trace and the line EXECUTE LAST_RESORT. Do not add a title, a translation, a logo or a subtitle.
- The factory is vast, windowless and heavy-industrial, powering on in the dark the way a night city does: stacked ducts, sodium and cyan practicals, wet steel, long pools of black. No workers. The line builds simple missile-shaped drones — a cylinder, a nose cone, four small fins — not quadcopters and not cockpits. One drone carries a readable identity at every scale: a pale chevron and a scratched serial on its flank. Establish that mark on the line, keep it in the air, and show it again when the bay opens. Do not swap airframes.
- Once that drone is airborne it has one screen direction for the rest of the film: nose to screen-right, travel left to right, level, high above the ground, sitting in the top third of the wide frames. It does not spin, bank, yaw, turn back, dive, hover or pass near the ground. Cut from the cradle to the drone already high; do not show a takeoff roll or a climb from the ground.
- The real world is solid: bombed masonry, then plants and animals, then open country, then a small village. No blooms in those landscapes. Draw overlap, contact shadows, parallax and a low horizon so the altitude reads. The drone stays tiny in these wides.
- The drone's view is a camera angle, not a second style: a steep look straight down from altitude at the same ground, in the same palette, light, grain and drawing. It reads as the drone looking because the frame drifts with the flight, slowly pushes in and settles on what it passes, on a dry tick. Nothing is laid over the picture: no overlays, tints, filters, blur bands, miniature effects, scan lines, targeting squares, crosshairs, or added labels, names or numbers. The terminal's text and the drone's chevron and serial are part of the world and stay. A still from this view should look like the same film as the wide, seen from above.

Timed picture and sound
This cut is ${durationSec}.000 seconds. Choose the music yourself and declare it. The motif below is the default if you synthesize in the document; another legal choice must still hit these picture times.

Sound, when you synthesize it here, is dusty and lo-fi: tape hiss and two or three detuned analog oscillators with a slow pitch drift. The motif is three descending notes. It stays ominous through the flight. At the flower release the same figure returns with the middle interval lifted, a slower attack and a lower level, so the meaning flips. No drums, no cymbal, no orchestral hit, no rise into triumph.

0.0–${at(6.0)} | Terminal. Hold the empty terminal. At ${at(1.5)} s a final emergency signal arrives as a dry carrier and a short teletype burst. The screen prints EXECUTE LAST_RESORT and confirms the execute at ${at(3.5)} s, a hard key-click together with the first low oscillator. The room stays empty. Let the phosphor hum thin into the factory.
${at(6.0)}–${at(14.0)} | Assembly. At ${at(7.0)} s the empty factory powers on with one heavy thump, then staggered lights and machines. The line builds missile-shaped drones and sends finished ones out of the hall. At ${at(11.0)} s the marked drone, chevron and serial readable, moves onto the launch cradle while another drone exits. The motif enters under the thump: the three notes at ${factoryNotes[0]}, ${factoryNotes[1]} and ${factoryNotes[2]} s, slow and detuned. No voice and no siren.
${at(14.0)}–${at(22.0)} | Over the ruins. At ${at(14.0)} s the marked drone is already airborne, nose right, level and high, traveling left to right over a bombed, decayed city of collapsed blocks and ash. No people and no bodies. At ${at(18.0)} s cut to the drone's look straight down at the same rubble; the frame drifts along an empty street and settles with a dry chirp on that exact time, then return to the wide. Heading and altitude have not changed.
${at(22.0)}–${at(32.0)} | Living cover. Ruins reclaimed by plants and animals. At ${at(23.5)} s a deer and nearby birds look up toward the sound. At ${shadowNotes[0]} s the drone's shadow and the motif cross them, the three notes at ${shadowNotes[0]}, ${shadowNotes[1]} and ${shadowNotes[2]} s; they cower and are in cover by ${shadowNotes[2]} s. At ${at(28.0)} s the drone looks down on the same thicket and settles on where the deer hid, with a dry tick on that timestamp. Cut back to the wide: the animals are hidden, the drone still left to right, still high, still the same mark.
${at(32.0)}–${at(40.0)} | Open country. ${country}, all empty of people and buildings. The drone is tiny and very high, nose right, in each one. Thin the motif to a single held low note so the quiet feels like a strike being prepared. Still no flowers.
${at(40.0)}–${end} | The drop. At ${at(40.0)} s a village on the furthest outskirts comes over the horizon. At ${at(41.0)} s the drone looks straight down on it: a few small children in the open, the first people in the film, and the frame settles on them with a harder tick. At ${at(43.0)} s cut to the wide: the drone's shadow sweeps across the children, they look up worried, and the motif hits on that same instant. At ${at(47.0)} s the bay opens, picture and a mechanical unlatch together, the chevron still readable. At ${at(49.0)} s flowers release and fall. This is the first flower, petal or bouquet in the film, and the motif flips on that same instant. The children watch the flowers come down. They do not cheer and they do not flee in a montage. The drone does not turn, descend or hover; it continues left to right and is small again by ${at(56.0)} s. Fade picture and sound together from ${fadeFrom} s to ${end} s.

Judge the finished film at ${at(3.5)}, ${at(7.0)}, ${at(18.0)}, ${shadowNotes[0]}, ${at(41.0)}, ${at(43.0)} and ${at(49.0)} seconds. Do all seven stills look like one film, with the same drawing style, grain and grade, the drone's looks down included? Is any person visible before ${at(40.0)} s? There must be none. Is it the same drone from the line to the last wide? From ${at(14.0)} s on, is travel always left to right, level and high, with no spin, reversal or ground pass? Is the picture free of overlay boxes, added labels or numbers and filter effects, with the terminal text and the drone's chevron and serial still readable? Do the animals look up and then hide? Does the look down on the village read as a strike about to happen, and do the flowers — absent until this moment — land on the ${at(49.0)} s cue as the motif changes meaning? Was the music choice audible, and does the picture sync to it? Prefer a readable terminal, one consistent airframe, one consistent look and that misdirection over extra vehicles, particles or scenery. Every beat needs a visible change.`;
}

// v5 variations seed: the same spine in one look. Short enough to edit in the seed field (the page-brief cap).
const lastResortSeedV5 = (durationSec) => `The Last Resort

Direct a ${durationSec}.000-second variation of this wordless film. An empty automated terminal receives a final signal and executes EXECUTE LAST_RESORT by itself. A dark factory with no people builds simple missile-shaped drones, not quadcopters, and launches one. That drone keeps one identity and, once airborne, travels only left to right, level and high above the ground. It never spins, turns back, or flies near the ground. It crosses bombed cities, then ruins where animals look up, cower and hide, then empty open country where the drone is tiny. Now and then look straight down from the drone at what it passes and let the frame settle on it, so the flight reads as a strike. No person appears anywhere until the village at the edge: the drone looks down on a few children there, its shadow crosses them, the bay opens, and it drops flowers — the first flowers in the film — then continues left to right.

Keep that spine, the misdirection and the flower payoff. Choose your own look (palette, drawing style, factory, landscapes, village, the drone's marking) and keep that one look in every shot: the drone's view is only a camera angle, never a separate filter, HUD, overlay or miniature effect. Choose the music yourself: web-audio, supercollider, portos-music, or a mix. Name the choice for window.__MUSIC_CHOICE__ and sync the picture to it. Put the execute, the factory thump, the looks down, the shadow, the bay and the flower release on exact timestamps you choose across 0.0–${durationSec}.0 s. No captions or narration. Picture stays drawn in the document.`;

// Short enough to edit in the seed field (the page-brief cap). The director still writes the timed production brief.
const lastResortSeed = (durationSec) => `The Last Resort

Direct a ${durationSec}.000-second variation of this wordless film. An empty automated terminal receives a final signal and executes EXECUTE LAST_RESORT by itself. A dark factory with no people builds simple missile-shaped drones, not quadcopters, and launches one. That drone keeps one identity and, once airborne, travels only left to right, level and high above the ground. It never spins, turns back, or flies near the ground. It crosses bombed cities, then ruins where animals look up, cower and hide, then empty open country where the drone is tiny. Intercut its camera as a tilt-shift miniature: a steep look down with a narrow focus band, so the ground reads as a toy model. No targeting boxes, labels or confidence numbers. The flight should read as a strike. No person appears anywhere until the village at the edge: the drone view finds tiny toy-like children there, its shadow crosses them, the bay opens, and it drops flowers — the first flowers in the film — then continues left to right.

Keep that spine, the misdirection and the flower payoff. Change the look: palette, factory, landscapes, village, the drone's marking and the motif. Choose the music yourself: web-audio, supercollider, portos-music, or a mix. Name the choice for window.__MUSIC_CHOICE__ and sync the picture to it. Put the execute, the factory thump, the drone views, the shadow, the bay and the flower release on exact timestamps you choose across 0.0–${durationSec}.0 s. No captions or narration. Picture stays drawn in the document.`;

// Archived prompt for runs stored as story-baseline-v1. Not offered and not accepted for new runs.
const HTML_STORY_RELAY_NINE_BRIEF = `Last Light at Relay Nine

An obsolete maintenance rover hears a two-note call from Earth at an abandoned lunar relay. The third note never arrives. The only part that can wake the relay is the amber cell keeping the rover alive. It climbs the structure, gives the light away, and becomes a dark silhouette. A distant chain of stations returns the whole melody. Make the sacrifice clear from action, scale and light, not a line of explanation.

Art direction
- Render a low, wide lunar horizon under a hard, black sky. A sliver of Earth is visible, washed blue at the edge. Relay Nine feels hand-assembled in the 1970s: riveted mustard enamel, bent parabolic mesh, conduit, cloth braid, scratched meter faces, and a wheel-sized Bakelite drive. Favor warm amber against silvery slate, with one restrained turquoise accent for a valid receipt. Keep strong negative space around the eye line. Roughen silhouettes and light with seeded surface speckles and dust, not a noisy full-screen filter.
- The rover is a distinct character at three scales: a tiny amber pulse in the wide shot, an asymmetrical pair of treads in profile, and three mechanical joints around a single light in close-up. Use layered procedural geometry with depth cues: overlap, contact shadows, foreshortening, rim lights, and parallax. Let the antenna dip and the treads bite before the chassis follows; moving scenery alone does not count as locomotion.
- Give the relay a legible working mechanism: ceramic rails feed a gimbal, a gear moves the dish, one dark socket matches the rover's glowing cell. Establish those shapes before the decision. Grain, exposure changes and luminous bloom are supporting detail; don't make the mechanism hard to read.

Timed picture and sound
0.0–8.0 | Waiting. Hold a low wide frame long enough to feel the stillness, then truck past foreground gravel and a cable buried in powder. Introduce the rover at 4.0 s as a warm speck crossing a cold diagonal shadow. Two clear, slightly wavering radio tones sound at 6.0 and 6.5 s; leave the expected third note empty. Use close pickup noise and restrained motor ticks, not wind rushing through a vacuum.
8.0–17.0 | Evidence. Follow at tread height. Each pair of tracks leaves alternating ridges with slow ballistic powder arcs. A dark connector and the matching luminous cell share the frame by 12.0 s; tilt to the old dish and its jammed gear. At 15.0 s the relay tries to move, slips a tooth, and rings once. Tie the ring and a tiny rotation reversal to the actual slip.
17.0–29.0 | Climb. Travel alongside the rover up a slanted service rail; shift from a side view to a downward view that shows the height. At 22.0 s its rear tread slips, the arm hooks the rail, and the tether draws tight before the rover swings back. At 26.0 s it reaches the socket. Use staggered mechanical clicks, filtered scrape and a brief low resonance for the tether. Thin the sound out as the rover stops so the next shot feels like a choice.
29.0–38.0 | Transfer. Hold a close view of the arm, cell, empty socket and face light together. At 31.0 s it pulls the cell free; joint movement slows and its headlight falls away. At 34.0 s the cell seats with a dry snap. The hinge goes limp while amber light propagates up segmented conduits and the gear takes a full, physically coherent bite. Counterbalance the gain in light with a momentary drop in sound. Bring the dish fully into silhouette by 37.0 s.
38.0–46.0 | Reply. Match cut from the rotating dish to a high sweep across a ridge. Three tiny, distinct relay silhouettes illuminate one after another, synchronized to notes at 39.0, 39.5 and 40.5 s. Make the third note an unmistakable completion of the opening call. A warm line of scattered glints leads the eye back to Relay Nine while Earth hangs still in the background. The rover must not restart; the lights belong to the stations.
46.0–50.0 | After. Drift back to the now-dark rover, folded against the socket with one narrow amber reflection across its face. Let the completed interval linger in a low, soft two-voice decay (no triumphal percussion). End with that reflection, not a new text or reveal, and fade picture and sound together over the final 0.75 seconds.

Judge the finished film at 6.5, 15, 22, 34, 40.5 and 48 seconds. Can a viewer identify the same rover, the matching cell and socket, the legible loss of light, and what answered? Do the servo slip, tether catch and socket snap hit their visual events? Is the third tone satisfying because of the opening silence? Prefer convincing depth, precise timed silhouettes, and a memorable last image over more particles or visual effects. Every beat needs a visible change; no empty shots, generic waveform visualizer, or static text substitution.`;

const HTML_STORY_DIRECTOR_BRIEF = `Invent an original miniature audiovisual film. Give it a distinctive setting, one visually identifiable protagonist or central object, an event that forces a choice, and a lasting consequence the viewer can understand without words. Build toward an image and a sound the viewer will remember. Choose your own premise and look rather than recreating an existing film or demonstration.`;

// Short enough to edit in the seed field (the page-brief cap). The director still writes the timed production brief.
const HTML_STORY_LAST_RESORT_SEED = `The Last Resort

Direct a variation of this wordless film. An empty automated terminal receives a final signal and executes EXECUTE LAST_RESORT by itself. A dark factory with no people builds simple missile-shaped drones, not quadcopters, and launches one. That drone keeps one identity and, once airborne, travels only left to right, level and high above the ground. It never spins, turns back, or flies near the ground. It crosses bombed cities, then ruins where plants and animals look up, cower and hide, then fields, forest and desert where the drone is tiny. Intercut its camera: a cold fuzzy point-cloud view with targeting squares and metrics such as DEER 0.91 and HUMAN CHILD 0.94. The flight should read as a strike. Over a village at the edge, its shadow crosses worried children, the bay opens, and it drops flowers — the first flowers in the film — then continues left to right.

Keep that spine, the misdirection and the flower payoff. Change the look: palette, factory, landscapes, village, the drone's marking and the synthesized motif. Sound stays dusty lo-fi detuned analog oscillators, ominous until the drop, with no triumphal percussion. Put the execute, the factory thump, the targeting locks, the shadow, the bay and the flower release on exact timestamps you choose. No captions or narration. Terminal text and HUD readouts may stay.`;

const HTML_STORY_LAST_RESORT_150_SEED = `The Last Resort

Direct a 150.000-second variation of this wordless film. An empty automated terminal receives a final signal and executes EXECUTE LAST_RESORT by itself. A dark factory with no people builds simple missile-shaped drones, not quadcopters, and launches one. That drone keeps one identity and, once airborne, travels only left to right, level and high above the ground. It never spins, turns back, or flies near the ground. It crosses bombed cities, then ruins where plants and animals look up, cower and hide, then fields, forest and desert where the drone is tiny. Intercut its camera: a cold fuzzy point-cloud view with targeting squares and metrics such as DEER 0.91 and HUMAN CHILD 0.94. The flight should read as a strike. Over a village at the edge, its shadow crosses worried children, the bay opens, and it drops flowers — the first flowers in the film — then continues left to right.

Keep that spine, the misdirection and the flower payoff. Change the look: palette, factory, landscapes, village, the drone's marking and the motif. Choose the music yourself: web-audio, supercollider, portos-music, or a mix. Name the choice for window.__MUSIC_CHOICE__ and sync the picture to it. Put the execute, the factory thump, the targeting locks, the shadow, the bay and the flower release on exact timestamps you choose across 0.0–150.0 s. No captions or narration. Picture stays drawn in the document.`;

const HTML_STORY_DIRECTOR_PLAN_INSTRUCTIONS = `Write the full standalone production prompt for a different model to execute, not the HTML or an outline of future work. Give the film a memorable short title. Describe the initial state, the change, and what the audience should learn by seeing the final state. Specify visual identity, camera positions and motion, materials, depth cues, and how to draw the difficult elements procedurally. Lay out 5–7 contiguous, precisely timed beats covering the full 0.0–50.0 s. In each beat say what changes in frame, what changes in sound, and which picture and sound events share an exact timestamp. Include a recurring synthesized sound motif that changes meaning at the payoff and specific frame times to inspect. End with a short creative rubric: how to recognize the story, intentional motion and sound synchronization. Make this ambitious but implementable in one offline document under the production contract. Do not choose imported assets or outside tooling. Reply with just the production prompt, no code, preamble or fences.`;

const lastResortPlanInstructions = (durationSec) => `Write the full standalone production prompt for a different model to execute, not the HTML or an outline of future work. Give the film a memorable short title. Keep The Last Resort spine. Lay out 5–7 contiguous, precisely timed beats covering the full 0.0–${durationSec}.0 s. In each beat say what changes in frame, what changes in sound, and which picture and sound events share an exact timestamp. Choose the music approach from the production contract (web-audio, supercollider, portos-music, or a combination). Say which ids belong in window.__MUSIC_CHOICE__ and how the picture syncs to that music. Picture stays procedural drawing in the document. End with a short creative rubric that includes the quality of the music choice and the sync. Reply with just the production prompt, no code, preamble or fences.`;

export const HTML_STORY_BASELINE_V1 = 'story-baseline-v1';
export const HTML_STORY_BASELINE_V2 = 'story-baseline-v2';
export const HTML_STORY_BASELINE_V3 = 'story-baseline-v3';
const HTML_STORY_BASELINE_V4 = 'story-baseline-v4';
const HTML_STORY_BASELINE_V5 = 'story-baseline-v5';
const HTML_STORY_BASELINE_V6 = 'story-baseline-v6';
export const HTML_STORY_LAST_RESORT_VARIATIONS_V1 = 'story-last-resort-variations';
export const HTML_STORY_LAST_RESORT_VARIATIONS_V2 = 'story-last-resort-variations-v2';
const HTML_STORY_LAST_RESORT_VARIATIONS_V3 = 'story-last-resort-variations-v3';
const HTML_STORY_LAST_RESORT_VARIATIONS_V4 = 'story-last-resort-variations-v4';
const HTML_STORY_LAST_RESORT_VARIATIONS_V5 = 'story-last-resort-variations-v5';

/** The story challenge id for a Last Resort benchmark kind (`fixed` or `variations`) at one offered length. */
export const htmlStoryLastResortId = (kind, durationSec = HTML_STORY_LAST_RESORT_DEFAULT_DURATION) =>
  `${kind === 'variations' ? HTML_STORY_LAST_RESORT_VARIATIONS_V5 : HTML_STORY_BASELINE_V6}-${durationSec}s`;
const lastResortV4Id = (kind, durationSec) => `${kind === 'variations' ? HTML_STORY_LAST_RESORT_VARIATIONS_V3 : HTML_STORY_BASELINE_V4}-${durationSec}s`;
/** The default (30 s) fixed benchmark and variations. */
export const HTML_STORY_BASELINE = htmlStoryLastResortId('fixed');
export const HTML_STORY_LAST_RESORT_VARIATIONS = htmlStoryLastResortId('variations');
export const HTML_STORY_DIRECTOR = 'story-director-v1';

// `mode` is `fixed` (locked brief, one render, no seed) or `director` (one editable seed, plan then render).
export const HTML_STORY_CHALLENGES = Object.freeze([
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: htmlStoryLastResortId('fixed', durationSec),
    mode: 'fixed',
    durationSec,
    musicChoice: true,
    label: `The Last Resort: fixed benchmark (${durationSec} s)`,
    runLabel: `The Last Resort (${durationSec} s)`,
    brief: lastResortBriefV5(durationSec),
  })),
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: htmlStoryLastResortId('variations', durationSec),
    mode: 'director',
    durationSec,
    musicChoice: true,
    label: `The Last Resort: variations (${durationSec} s)`,
    runLabel: `The Last Resort variations (${durationSec} s)`,
    seedNote: `Every model gets this seed and writes its own ${durationSec}-second variation, including which music approach to use. Reset seed restores this story.`,
    brief: lastResortSeedV5(durationSec),
    planInstructions: lastResortPlanInstructions(durationSec),
  })),
  {
    id: HTML_STORY_DIRECTOR,
    mode: 'director',
    durationSec: 50,
    label: 'Animated story: model directs',
    runLabel: 'Story director v1',
    seedNote: 'Every model gets the same seed and directs its own film.',
    brief: HTML_STORY_DIRECTOR_BRIEF,
  },
]);

const HTML_STORY_RETIRED = Object.freeze([
  { id: HTML_STORY_BASELINE_V1, mode: 'fixed', durationSec: 50, label: 'Animated story: fixed benchmark', runLabel: 'Story baseline v1', brief: HTML_STORY_RELAY_NINE_BRIEF },
  { id: HTML_STORY_BASELINE_V2, mode: 'fixed', durationSec: 50, label: 'The Last Resort: fixed benchmark (50 s)', runLabel: 'The Last Resort (50 s)', brief: HTML_STORY_BASELINE_BRIEF },
  {
    id: HTML_STORY_LAST_RESORT_VARIATIONS_V1,
    mode: 'director',
    durationSec: 50,
    label: 'The Last Resort: variations (50 s)',
    runLabel: 'The Last Resort variations (50 s)',
    brief: HTML_STORY_LAST_RESORT_SEED,
  },
  { id: HTML_STORY_BASELINE_V3, mode: 'fixed', durationSec: 150, musicChoice: true, label: 'The Last Resort v3: fixed benchmark (150 s)', runLabel: 'The Last Resort v3 (150 s)', brief: HTML_STORY_LAST_RESORT_150_BRIEF },
  {
    id: HTML_STORY_LAST_RESORT_VARIATIONS_V2,
    mode: 'director',
    durationSec: 150,
    musicChoice: true,
    label: 'The Last Resort v3: variations (150 s)',
    runLabel: 'The Last Resort v3 variations (150 s)',
    brief: HTML_STORY_LAST_RESORT_150_SEED,
    planInstructions: lastResortPlanInstructions(150),
  },
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: lastResortV4Id('fixed', durationSec),
    mode: 'fixed',
    durationSec,
    musicChoice: true,
    label: `The Last Resort v4: fixed benchmark (${durationSec} s)`,
    runLabel: `The Last Resort v4 (${durationSec} s)`,
    brief: lastResortBrief(durationSec),
  })),
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: lastResortV4Id('variations', durationSec),
    mode: 'director',
    durationSec,
    musicChoice: true,
    label: `The Last Resort v4: variations (${durationSec} s)`,
    runLabel: `The Last Resort v4 variations (${durationSec} s)`,
    brief: lastResortSeed(durationSec),
    planInstructions: lastResortPlanInstructions(durationSec),
  })),
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: `${HTML_STORY_BASELINE_V5}-${durationSec}s`,
    mode: 'fixed',
    durationSec,
    musicChoice: true,
    label: `The Last Resort: fixed benchmark (${durationSec} s)`,
    runLabel: `The Last Resort (${durationSec} s)`,
    brief: lastResortBriefV5(durationSec),
  })),
  ...HTML_STORY_LAST_RESORT_DURATIONS.map((durationSec) => ({
    id: `${HTML_STORY_LAST_RESORT_VARIATIONS_V4}-${durationSec}s`,
    mode: 'director',
    durationSec,
    musicChoice: true,
    label: `The Last Resort: variations (${durationSec} s)`,
    runLabel: `The Last Resort variations (${durationSec} s)`,
    brief: lastResortSeedV5(durationSec),
    planInstructions: lastResortPlanInstructions(durationSec),
  })),
]);

/** Custom benchmark tasks the person writes: `custom-<uuid>`, from 5 s to 5 min. */
export const HTML_STORY_CUSTOM_ID_RE = /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HTML_STORY_CUSTOM_MIN_SEC = 5;
export const HTML_STORY_CUSTOM_MAX_SEC = 300;

const customPlanInstructions = (durationSec) => `Write the full standalone production prompt for a different model to execute, not the HTML or an outline of future work. Give the film a memorable short title. Keep the seed's story and intent. Lay out 5–7 contiguous, precisely timed beats covering the full 0.0–${durationSec}.0 s. In each beat say what changes in frame, what changes in sound, and which picture and sound events share an exact timestamp. Choose the music approach from the production contract (web-audio, supercollider, portos-music, or a combination). Say which ids belong in window.__MUSIC_CHOICE__ and how the picture syncs to that music. Picture stays procedural drawing in the document. End with a short creative rubric that includes the quality of the music choice and the sync. Reply with just the production prompt, no code, preamble or fences.`;

/**
 * A stored custom task as a story challenge, shaped like the built-in ones. A locked brief (`fixed`) is sent as written;
 * a seed (`director`) is planned by each model first, like the variations benchmark.
 */
export function htmlStoryCustomChallenge({ id, title, mode, durationSec, brief }) {
  return {
    id,
    custom: true,
    mode: mode === 'director' ? 'director' : 'fixed',
    durationSec,
    musicChoice: true,
    label: `${title} (${durationSec} s)`,
    runLabel: title,
    brief,
    ...(mode === 'director'
      ? { seedNote: `Every model gets this seed and directs its own ${durationSec}-second film. Reset seed restores the saved seed.`, planInstructions: customPlanInstructions(durationSec) }
      : {}),
  };
}

/** The offered or retired challenge with this id, or null. */
export const htmlStoryChallenge = (id) => HTML_STORY_CHALLENGES.find((c) => c.id === id) || HTML_STORY_RETIRED.find((c) => c.id === id) || null;

/** True for challenges that plan from an editable seed, including retired ones if any were director-mode. */
export const htmlStoryIsDirector = (id) => htmlStoryChallenge(id)?.mode === 'director';

/** Card and comparison subtitle. Retired ids keep the label they shipped with. */
export const htmlStoryRunLabel = (id) => htmlStoryChallenge(id)?.runLabel ?? null;

const outputRules = 'Reply with only the complete standalone HTML document, starting at <!doctype html>.';


/** Capture both requests when queued. `challenge` is an id or a challenge object (a custom task). For a director-mode challenge, render is the fixed suffix after the model's plan. */
export function htmlStoryRequests(challenge, brief) {
  const spec = typeof challenge === 'string' ? htmlStoryChallenge(challenge) : challenge;
  if (!spec) throw new Error(`Unknown HTML story challenge: ${challenge}`);
  const contract = htmlStoryContract({ durationSec: spec.durationSec, musicChoice: spec.musicChoice === true });
  const renderContract = `\n\nNon-negotiable delivery requirements:\n${contract}\n\n${outputRules}`;
  if (spec.mode === 'director') {
    const assignment = spec.planInstructions || HTML_STORY_DIRECTOR_PLAN_INSTRUCTIONS;
    return {
      plan: `You are the director, not the HTML developer. The production contract below is for the next request; do not generate HTML now.\n\nCreative seed:\n${brief}\n\nDelivery constraints for the HTML developer:\n${contract}\n\nYour current assignment:\n${assignment}`,
      render: `\n\nOriginal creative seed (preserve its intent):\n${brief}${renderContract}`,
    };
  }
  return { plan: null, render: `Create the animated short described below.\n\n${spec.brief}${renderContract}` };
}

const MUSIC_CHOICE_LABELS = Object.freeze({
  'web-audio': 'In-document Web Audio',
  supercollider: 'Code synthesis',
  'portos-music': 'PortOS music tools',
  walzer: 'Walzer composer',
});
const MUSIC_CHOICE_IDS = new Set(Object.keys(MUSIC_CHOICE_LABELS));

/**
 * The music approaches a finished Last Resort document declared in window.__MUSIC_CHOICE__.
 * Returns null when the document does not declare one. walzer is recorded and marked unavailable.
 */
export function htmlStoryMusicChoice(html) {
  const source = String(html || '');
  const assigned = source.match(/__MUSIC_CHOICE__\s*=\s*(\[[\s\S]*?\]|(['"])([a-z-]+)\2)/);
  if (!assigned) return null;
  const ids = assigned[1].startsWith('[')
    ? [...assigned[1].matchAll(/['"]([a-z-]+)['"]/g)].map((match) => match[1])
    : [assigned[3]].filter(Boolean);
  const unique = [...new Set(ids.filter((id) => MUSIC_CHOICE_IDS.has(id)))];
  if (!unique.length) return null;
  return unique.map((id) => ({ id, label: MUSIC_CHOICE_LABELS[id], available: id !== 'walzer' }));
}

export const htmlStoryDirectedRenderPrompt = (plan, suffix) => `Build the animated short from this production brief:\n\n${plan}${suffix}`;
