/** Build a single Film study render from a screenplay excerpt and ordered, role-labeled gallery references. */
export const STUDY_LIMIT = 8;

export function studyExcerpt(shots) {
  return shots.flatMap((shot, index) => [
    shot.heading !== shots[index - 1]?.heading && shot.heading,
    shot.direction,
    ...(shot.blocks?.length ? shot.blocks.map(line => [line.name, line.text].filter(Boolean).join('\n')) : [shot.action]),
  ]).filter(Boolean).join('\n\n');
}

export function studyRequest({ scene, look, note, references = [], layout = false, backend = 'grok', coverage = 'angles' }) {
  const grok = backend === 'grok';
  const duration = grok ? 15 : 30;
  if (!grok && backend !== 'runway') throw new Error('Choose a study renderer.');
  if (!scene.trim()) throw new Error('Add a scene to study.');
  if (references.length > STUDY_LIMIT) throw new Error('Choose up to eight references.');
  const loose = grok && layout && references.length > 1;
  if (loose && references.length > 7) throw new Error('Choose up to seven references for a flexible opening.');
  const [first, ...rest] = references;
  const bindings = references.map(({ role, filename }, index) => {
    if (!role.trim() || !filename) throw new Error('Give each reference a role.');
    const tag = loose ? '<IMAGE_' + (index + 1) + '>' : grok ? (index ? '<IMAGE_' + index + '>' : 'Opening frame')
      : references.length === 1 ? 'Opening frame' : '@Image' + (index + 1);
    return tag + ' — ' + role.trim();
  });
  const doorway = /\b(?:door(?:way|frame)?s?|entrances?|thresholds?|gateways?)\b/i.test([scene, note, ...bindings].join(' '));
  const prompt = [
    look.trim(),
    'Create a single ' + duration + '-second visual study. Maintain the same cast, ages, clothes, architecture, light direction and props across cuts within each setting.',
    'Give each moving subject and the camera a physically clear route. Keep the positions of fixed obstacles consistent.',
    doorway && 'For doorway crossings, line up with one open passage before reaching it. Pass between the jambs, clear of any center post. Show the whole body through before the next action on the far side.',
    coverage === 'timed'
      ? 'Each time mark starts a new shot. Cut on the indicated second to a clearly different camera setup. Keep faces and locations consistent.'
      : coverage === 'story'
      ? 'Show the action in story order in 7–9 clear shots. Hold long enough to read the cause of each reaction. Preserve screen direction.'
      : 'Find distinct full-frame views of every beat, roughly one fresh composition per half second. Vary distance and angle. Include wide masters, reverses, thresholds, eyelines, and close details.',
    'Use sharp hard cuts with steady, readable frames. No split screens, dissolves or music.',
    bindings.length && 'Reference roles\n' + bindings.join('\n'),
    note.trim() && 'Direction\n' + note.trim(),
    'Dialogue and narration are audio only. Keep every frame free of subtitles, captions, titles and text overlays. Never display script cues or invent signs or props to repeat what someone says.',
    'Scene\n' + scene.trim(),
  ].filter(Boolean).join('\n\n');
  if (prompt.length > 15000) throw new Error('Shorten the study prompt to 15,000 characters or fewer.');
  return {
    backend, mode: first ? 'image' : 'text', width: 1280, height: 720, prompt,
    ...(loose && { grokOpening: 'layout' }),
    ...(first && { sourceImageFile: first.filename }),
    ...(rest.length && { referenceImageFiles: rest.map(ref => ref.filename) }),
    ...(grok ? { grokDuration: duration } : { runwayModelId: 'seedance2_5', runwayDuration: duration, runwayResolution: '480p' }),
  };
}
