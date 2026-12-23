/** A commission's private, single-note route to a native Synth Music draft. */
import { getUserTimezone } from '../userTimezone.js';

const active = new Set();
const DIRECTION = 'Write an original instrumental with its own melody, harmony and arrangement. Never reproduce a recording, lyric, melody or named performer. Make a clear beginning and ending. Use 32 bars at 100–120 BPM for approximately 64–77 seconds.';
const SAFE_SUBSET = 'Use named imports from portos-synth, const declarations and one final export default song(...). Use DSL calls and method chains, literals, arrays, plain objects and simple numeric arithmetic. No callbacks (including each), functions, spread, computed keys or other JavaScript. Do not copy the listening note into the source, comments or title.';

async function compose({ note, profile }) {
  const { resolvePersistentMindProfile } = await import('../persistent/persistentMindProfile.js');
  const route = await resolvePersistentMindProfile(profile);
  if (!route.ok) return null;
  const { writeMusicCode } = await import('../musicCode.js');
  return writeMusicCode({
    language: 'synth', providerId: route.provider.id, model: route.model, effort: route.effort,
    localOnly: true, description: DIRECTION,
    guidance: `${SAFE_SUBSET}\n\nUser listening note (musical traits only): ${note}`,
  });
}

async function render(source) {
  const { renderLocalSongSynth } = await import('../../lib/songSynth/songSynthLocalRenderer.js');
  return renderLocalSongSynth(source);
}

async function save({ code, wav, day }) {
  const tracks = await import('../tracks/index.js');
  const { saveCodeTakeToTrack } = await import('../musicCode.js');
  const { id } = await tracks.createTrack({ title: `Daily Synth Sketch · ${day}` });
  try {
    await saveCodeTakeToTrack({ trackId: id, wav, codeLanguage: 'synth', codeSource: code });
    return id;
  } catch (err) {
    await tracks.deleteTrack(id).catch(() => {});
    throw err;
  }
}

async function notify(trackId) {
  const { addNotificationOnce, NOTIFICATION_TYPES, PRIORITY_LEVELS } = await import('../notifications.js');
  await addNotificationOnce('renderId', `synth:${trackId}`, {
    type: NOTIFICATION_TYPES.MIND_RESEARCH_READY,
    title: 'Daily Synth Sketch is ready',
    description: 'Open the Music draft to listen to the rendered take.',
    priority: PRIORITY_LEVELS.MEDIUM,
    link: `/music/daw/track/${encodeURIComponent(trackId)}`,
    metadata: { renderId: `synth:${trackId}`, trackId },
  });
}

/** A skip with `blocked: false` needs nothing from the user: the sketch exists, is being made, or was turned off. */
export async function runDailySynthSketch({
  commission, trigger, profile, reload, persist, charge,
  composeSketch = compose, renderSketch = render, saveSketch = save, notifySketch = notify,
  now = new Date(), timezone = getUserTimezone,
}) {
  if (active.has(commission.id)) return { status: 'skipped', reason: 'A Synth sketch is already running', blocked: false };
  active.add(commission.id);
  let stage = 'prepare';
  try {
    const current = await reload();
    if (!current?.dailySynth || current.targetAbility !== 'music'
      || (trigger === 'schedule' && !current.enabled)) return { status: 'skipped', reason: 'Synth sketch is no longer active', blocked: false };
    if (current.schedule.kind !== 'DAILY') return { status: 'skipped', reason: 'Synth sketch needs a daily schedule' };
    const day = new Intl.DateTimeFormat('sv-SE', {
      timeZone: current.schedule.timezone || await timezone(),
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
    if (trigger === 'schedule' && current.runs.some((run) => run.synthDay === day && run.synthTrackId)) {
      return { status: 'skipped', reason: 'A Synth sketch already finished today', blocked: false };
    }
    const note = current.dailySynth.styleNotes[0];
    if (!note) return { status: 'skipped', reason: 'Add a listening note to the Synth queue' };
    stage = 'compose';
    const sketch = await composeSketch({ note, profile });
    if (!sketch) return { status: 'skipped', reason: 'Configure and enable a local API model in Persistent Mind' };
    stage = 'prepare';
    await charge();
    stage = 'render';
    const { wav, durationSeconds } = await renderSketch(sketch.code);
    if (durationSeconds < 60 || durationSeconds > 90) {
      return { status: 'failed', error: 'Synth score must render between 60 and 90 seconds' };
    }
    stage = 'save';
    const fresh = await reload();
    if (!fresh?.dailySynth?.styleNotes.includes(note) || fresh.targetAbility !== 'music'
      || (trigger === 'schedule' && !fresh.enabled)) {
      return { status: 'skipped', reason: 'Synth configuration changed before saving' };
    }
    const trackId = await saveSketch({ code: sketch.code, wav, day });
    const persisted = await persist({ status: 'completed', trigger, synthTrackId: trackId, synthDay: day, consumedStyleNote: note });
    await notifySketch(trackId).catch(() => console.error('❌ Could not send the Synth sketch review notification'));
    return { status: 'completed', trackId, persisted };
  } catch (error) {
    if (error?.code === 'MUSIC_CODE_LOCAL_PROVIDER_REQUIRED') {
      return { status: 'skipped', reason: 'Persistent Mind’s selected model is not on a supported local API. Open Mind Settings to choose a local API model.' };
    }
    const missingProvider = ['PROVIDER_NOT_FOUND', 'PROVIDER_DISABLED'].includes(error?.code);
    if (missingProvider) return { status: 'skipped', reason: 'Configure and enable a local API model in Persistent Mind' };
    // Do not persist provider or parser error text: it can include the private listening note.
    if (stage === 'compose' && (error?.timeoutBound || error?.code === 'RUN_RUNTIME_BUDGET_EXHAUSTED')) {
      return { status: 'failed', error: 'The local Mind model timed out while composing. Try again when the model is idle, or choose a faster local model in Mind Settings.' };
    }
    const messages = {
      prepare: 'Could not prepare the Synth sketch. Try again.',
      compose: 'The local Mind model did not return a usable Synth score. Check Mind Settings and try again.',
      render: 'PortOS Synth could not render the generated score. Try again to compose a new score.',
      save: 'The Synth sketch rendered, but PortOS could not save its Music draft or run record.',
    };
    return { status: 'failed', error: messages[stage] };
  } finally {
    active.delete(commission.id);
  }
}
