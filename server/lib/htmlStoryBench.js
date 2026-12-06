/** Versioned audiovisual film briefs and shared request builders for HTML Pages benchmarks. */

const HTML_STORY_CONTRACT = `Production contract for the animator:
- Deliver one complete standalone HTML document with inline CSS and JavaScript. Draw and synthesize everything here using browser primitives (Canvas, SVG, CSS, or native WebGL). No libraries, imports, network requests, remote assets, fonts, or audio; no files besides the document. It must run in an offline sandboxed iframe without a privileged origin.
- Make a complete 50.000-second short, composed at 16:9 with a 1920x1080 reference frame and scaled to fit without cropping. A 30-fps reviewer should be able to sample all 1,500 frames. Use a shot timeline, distinctive staging, and an observable consequence to tell the story. Do not explain it through captions, dialogue, narration, or a slideshow of title cards.
- Expose window.renderAt(t), where t is seconds in [0, 50]. It must synchronously draw one clean frame and give the same pixels at the same t regardless of frame order; do not derive scene state from wall time, playback frame count, or accumulated random calls. Use a fixed seed and analytic motion or precomputed state. Do not bake playback controls into the film. Set window.__SCENE_READY__ = true only when the first frame can be drawn.
- Expose async window.renderAudio() returning an ArrayBuffer containing a stereo 48 kHz, 16-bit PCM WAV, exactly 2,400,000 sample frames. Synthesize it with OfflineAudioContext using seeded sound sources, shaped envelopes and stereo placement. Keep peaks at or below -1 dBFS, avoid clipping and abrupt start/stop clicks, and give quiet beats room to breathe. Anchor key impacts to the same times as picture events, not to frame callbacks. This method must work without starting audible playback.
- Start on a composed, silent preview frame with a clearly labeled Play with sound button. Unlock audio from the user gesture, then drive the picture from the sound playback clock using the same synthesized track as renderAudio(). Give the viewer a way to replay from zero; restart sound and picture together without leaving an old soundtrack running. Keep controls outside the film image.
- Verify the code against scene continuity, frame order, visible camera motion, synchronized sound cues, a readable silent thumbnail, and a clean start and replay. Use bounded, reusable drawing state so the film remains practical to preview. Output the whole HTML document and nothing else, starting at <!doctype html>.`;

const HTML_STORY_BASELINE_BRIEF = `Last Light at Relay Nine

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

const HTML_STORY_DIRECTOR_PLAN_INSTRUCTIONS = `Write the full standalone production prompt for a different model to execute, not the HTML or an outline of future work. Give the film a memorable short title. Describe the initial state, the change, and what the audience should learn by seeing the final state. Specify visual identity, camera positions and motion, materials, depth cues, and how to draw the difficult elements procedurally. Lay out 5–7 contiguous, precisely timed beats covering the full 0.0–50.0 s. In each beat say what changes in frame, what changes in sound, and which picture and sound events share an exact timestamp. Include a recurring synthesized sound motif that changes meaning at the payoff and specific frame times to inspect. End with a short creative rubric: how to recognize the story, intentional motion and sound synchronization. Make this ambitious but implementable in one offline document under the production contract. Do not choose imported assets or outside tooling. Reply with just the production prompt, no code, preamble or fences.`;

export const HTML_STORY_BASELINE = 'story-baseline-v1';
export const HTML_STORY_DIRECTOR = 'story-director-v1';

export const HTML_STORY_CHALLENGES = Object.freeze([
  { id: HTML_STORY_BASELINE, label: 'Animated story: fixed benchmark', brief: HTML_STORY_BASELINE_BRIEF },
  { id: HTML_STORY_DIRECTOR, label: 'Animated story: model directs', brief: HTML_STORY_DIRECTOR_BRIEF },
]);

const outputRules = 'Reply with only the complete standalone HTML document, starting at <!doctype html>.';
const renderContract = `\n\nNon-negotiable delivery requirements:\n${HTML_STORY_CONTRACT}\n\n${outputRules}`;

/** Capture both requests when queued. For Director, render is the fixed suffix after the model's plan. */
export function htmlStoryRequests(challenge, brief) {
  if (challenge === HTML_STORY_BASELINE) {
    return { plan: null, render: `Create the animated short described below.\n\n${HTML_STORY_BASELINE_BRIEF}${renderContract}` };
  }
  return {
    plan: `You are the director, not the HTML developer. The production contract below is for the next request; do not generate HTML now.\n\nCreative seed:\n${brief}\n\nDelivery constraints for the HTML developer:\n${HTML_STORY_CONTRACT}\n\nYour current assignment:\n${HTML_STORY_DIRECTOR_PLAN_INSTRUCTIONS}`,
    render: `\n\nOriginal creative seed (preserve its intent):\n${brief}${renderContract}`,
  };
}

export const htmlStoryDirectedRenderPrompt = (plan, suffix) => `Build the animated short from this production brief:\n\n${plan}${suffix}`;
