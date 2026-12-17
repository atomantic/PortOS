// Turn a saved screenplay into timed shots and spoken and sound cues for the shared shot timeline.

const heading = /^(?:INT\.?\/EXT|INT|EXT|I\/E|EST)\.?\s+/i;
const marker = /^\[\[SHOT\s+([\w-]+)\s+(\d+(?:\.\d{1,3})?)s(?:\s*\|\s*(.*?))?\]\]$/i;
const sound = /^\[\[SOUND\s+(.+?)\]\]$/i;
// Script text may come from an import. A take can only name a gallery file.
const take = /^\[\[TAKE\s+([\w-][\w.-]*\.(png|webp|jpe?g|mp4|mov|m4v|webm))(?:\s*\|\s*(.+?))?\]\]$/i;
const speaker = /^\p{Lu}[\p{Lu}\p{M} .’'\d-]*(?:\([^)]+\))?$/u;
const voiceOver = /\(V\.?\s*O\.?\)/i;

function readBlocks(lines) {
  const action = [], narration = [], dialogue = [];
  for (const block of lines.join('\n').trim().split(/\n{2,}/)) {
    if (!block) continue;
    const [name, ...speech] = block.split('\n');
    if (speech.length && speaker.test(name)) {
      (voiceOver.test(name) ? narration : dialogue).push({ name, text: speech.join('\n') });
    } else action.push(block);
  }
  return { action: action.join('\n\n'), narration, dialogue };
}

// A script without shot notes gets one provisional shot per scene. Never infer
// hard cuts from blank lines between action, dialogue and parentheticals.
export function filmScript(body) {
  const scenes = [], sections = [], issues = [];
  const ids = new Set();
  let label = 'Opening', section = null, startSec = 0;
  let note = null, lines = [], sounds = [], takes = [];
  function flush() {
    const blocks = readBlocks(lines);
    lines = [];
    if (!note && !sounds.length && !blocks.action && !blocks.dialogue.length && !blocks.narration.length) return;
    const number = scenes.length + 1;
    const sceneId = note?.[1] ?? `auto-${number}`;
    const duration = note ? Number(note[2]) : 8;
    if (ids.has(sceneId)) issues.push(`Shot ID “${sceneId}” appears twice.`);
    if (duration < 0.1 || duration > 3600) issues.push(`Shot ${sceneId} needs a duration from 0.1 to 3600 seconds.`);
    ids.add(sceneId);
    const endSec = Math.round((startSec + duration) * 1000) / 1000;
    if (!section) {
      section = { label, startSec, number: sections.length + 1 };
      sections.push(section);
    }
    section.endSec = endSec;
    scenes.push({ sceneId, number, heading: label, section: section.number, startSec, endSec,
      direction: note?.[3] || '', estimated: !note, ...blocks, sound: sounds.join('\n'), takes });
    startSec = endSec;
    sounds = [];
    takes = [];
    note = null;
  }
  let titlePage = false;
  for (const [index, raw] of body.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (index === 0 && /^Title:/i.test(line)) titlePage = true;
    if (titlePage && !/^[a-z ]+:/i.test(line) && !/^\s+\S/.test(raw)) titlePage = false;
    const cut = line.match(marker);
    const cue = line.match(sound);
    const media = line.match(take);
    if (heading.test(line)) {
      flush();
      titlePage = false;
      section = null;
      label = line;
    } else if (cut) {
      flush();
      titlePage = false;
      note = cut;
    } else if (cue) {
      sounds.push(cue[1]);
    } else if (media && note) {
      const video = /^(mp4|mov|m4v|webm)$/i.test(media[2]);
      takes.push({ name: media[3] || media[1], video, src: `/data/${video ? 'videos' : 'images'}/${media[1]}` });
    } else if (/^\[\[(?:SHOT|SOUND|TAKE)\b/i.test(line)) {
      issues.push(`Check the note on line ${index + 1}.`);
    } else if (!titlePage) lines.push(line);
  }
  flush();
  const tracks = [['Narration', 'narration'], ['Dialogue', 'dialogue'], ['Sound', 'sound']].map(([label, key]) => ({
    label,
    cues: scenes.filter(shot => shot[key].length).map(shot => ({
      id: shot.sceneId, startSec: shot.startSec, endSec: shot.endSec,
      text: key === 'sound' ? shot.sound : shot[key].map(line => line.text).join(' '),
    })),
  })).filter(track => track.cues.length);
  return { scenes, sections, tracks, duration: startSec, issues };
}
