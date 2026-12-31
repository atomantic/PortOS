/** What one run of a sketch set makes, and which backends render it. Controlled by the commission form. */
import { CREATIVE_COMMISSION_ASPECT_RATIOS, SKETCH_NOTES_MAX, SKETCH_SET_MAX, SKETCH_TEXT_FORMS, SKETCH_TEXT_TENSES } from '../../../../server/lib/creative/creativeCommissionSpec.js';
import { MEDIA_BACKEND_BILLING, VIDEO_GEN_MODE } from '../../../../server/lib/generationModes.js';
import { DRAFT_CLIP_SECONDS, shotClipLength } from '../../../../server/lib/video/shotClipLength.js';
import { videoFormatIssue } from '../../../../server/lib/video/videoFormats.js';
import { Link } from '../../lib/router/index.js';
import { FormField } from '../ui/FormField';
import useRenderBackends from './useRenderBackends.js';
import { IMAGE_BACKEND_OPTIONS, MEDIA_SETTINGS_PATH, RENDER_BACKEND_AUTO, VIDEO_BACKEND_OPTIONS, inputCls, labelCls, sketchSetSize } from './commissionForm.js';

const COUNTS = [['image', 'Images'], ['clip', 'Video clips'], ['synth', 'Instrumental music'], ['text', 'Writing']];
const TEXT_FORM_LABELS = { prose: 'Short prose', poetry: 'Short poetry', starter: 'Writing starter', varied: 'Varied forms' };
const TEXT_TENSE_LABELS = { auto: 'Writer decides', present: 'Present tense', past: 'Past tense', future: 'Future tense' };
const SOURCES = [
  ['board', 'Mood boards'],
  ['mashup', 'Two mood boards mixed into one new look'],
  ['idea', 'Your Brain and catalog ideas (excluding generated commission sketches)'],
  ['unfinished', 'Videos, films and storyboards you left unfinished'],
];
// A set renders every day, so its backend is always the user's own choice and never an install default.
const pickable = (options) => options.filter(([id]) => id !== RENDER_BACKEND_AUTO);
const IMAGE_BACKENDS = pickable(IMAGE_BACKEND_OPTIONS);
const CLIP_BACKENDS = pickable(VIDEO_BACKEND_OPTIONS);
const isPaid = (id) => MEDIA_BACKEND_BILLING.some((backend) => backend.id === id && backend.metered);

export default function SketchSetSection({ sketchSet, aspectRatio, patchForm }) {
  const { counts, imageMode, clipMode, sources, explorePercent, notes, textForm, textTense } = sketchSet;
  const size = sketchSetSize(sketchSet);
  const makes = (kind) => Number(counts[kind]) > 0;
  const { missingBackend, videoContext } = useRenderBackends({ image: makes('image'), video: makes('clip') });
  const localClip = makes('clip') && clipMode === VIDEO_GEN_MODE.LOCAL && shotClipLength(clipMode, DRAFT_CLIP_SECONDS, {
    model: videoContext?.models?.find(({ id }) => id === videoContext.defaultModel),
  });
  const formatIssue = makes('clip') && videoFormatIssue(clipMode, aspectRatio, { textOnly: true });
  const backend = (field, label, value, options) => (
    <FormField label={label} labelClassName={labelCls}>
      <select className={inputCls} value={value} onChange={(e) => patchForm(['sketchSet', field], e.target.value)}>
        {options.map(([id, name]) => <option key={id} value={id}>{name}{isPaid(id) ? ' (paid)' : ''}</option>)}
      </select>
    </FormField>
  );
  const notSetUp = (sketchKind, kind, mode) => makes(sketchKind) && missingBackend(kind, mode) && (
    <p className="text-xs text-port-warning">
      This {sketchKind} backend is not set up. Set it up in <Link to={MEDIA_SETTINGS_PATH} className="underline">Media Gen Settings</Link>, or choose another one.
    </p>
  );
  const bills = (kind, mode, noun) => makes(kind) && isPaid(mode) && (
    <p className="text-xs text-port-warning">Every run bills {counts[kind]} {noun}{Number(counts[kind]) === 1 ? '' : 's'} to your account with this backend.</p>
  );
  return (<>
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Outputs per run</h3>
      <p className="text-xs text-port-text-muted">Choose how many of each kind to make. Set a count to zero to turn that kind off.</p>
      <div className="grid grid-cols-2 @min-[30rem]:grid-cols-4 gap-3">
        {COUNTS.map(([kind, label]) => (
          <FormField key={kind} label={label} labelClassName={labelCls}>
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={SKETCH_SET_MAX}
              className={inputCls}
              value={counts[kind]}
              onChange={(e) => patchForm(['sketchSet', 'counts'], { ...counts, [kind]: e.target.value })}
            />
          </FormField>
        ))}
      </div>
      <p className={`text-xs ${size && size <= SKETCH_SET_MAX ? 'text-port-text-muted' : 'text-port-warning'}`}>
        {size && size <= SKETCH_SET_MAX
          ? `${size} small ${size === 1 ? 'idea' : 'ideas'} from one request to the AI model. Like or dislike each one to steer the next run.`
          : `Choose 1 to ${SKETCH_SET_MAX} sketches in total.`}
      </p>
      {makes('text') && (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold text-port-text">Writing preferences</h4>
          <div className="grid grid-cols-1 @min-[24rem]:grid-cols-2 gap-3">
            <FormField label="Writing form" labelClassName={labelCls}>
              <select className={inputCls} value={textForm} onChange={e => patchForm(['sketchSet', 'textForm'], e.target.value)}>
                {SKETCH_TEXT_FORMS.map(form => <option key={form} value={form}>{TEXT_FORM_LABELS[form]}</option>)}
              </select>
            </FormField>
            <FormField label="Writing tense" labelClassName={labelCls}>
              <select className={inputCls} value={textTense} onChange={e => patchForm(['sketchSet', 'textTense'], e.target.value)}>
                {SKETCH_TEXT_TENSES.map(tense => <option key={tense} value={tense}>{TEXT_TENSE_LABELS[tense]}</option>)}
              </select>
            </FormField>
          </div>
          <p className="text-xs text-port-text-muted">Writing starters are a few opening lines for you to continue; varied forms let the writer alternate between prose, poems and starters.</p>
        </div>
      )}
      {(makes('image') || makes('clip')) && (
        <div className="grid grid-cols-1 @min-[24rem]:grid-cols-2 gap-3">
          {makes('image') && backend('imageMode', 'Image backend', imageMode, IMAGE_BACKENDS)}
          {makes('clip') && backend('clipMode', 'Clip backend', clipMode, CLIP_BACKENDS)}
          <FormField label="Aspect ratio" labelClassName={labelCls}>
            <select className={inputCls} value={aspectRatio} onChange={(e) => patchForm(['generation', 'aspectRatio'], e.target.value)}>
              {CREATIVE_COMMISSION_ASPECT_RATIOS.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
            </select>
          </FormField>
        </div>
      )}
      {formatIssue && <p role="status" className="text-xs text-port-warning">{formatIssue}</p>}
      {notSetUp('image', 'image', imageMode)}
      {notSetUp('clip', 'video', clipMode)}
      {bills('image', imageMode, 'image')}
      {bills('clip', clipMode, 'clip')}
      {localClip && <p className="text-xs text-port-text-muted">Your default video model makes each clip {Number(localClip.seconds.toFixed(1))} seconds long.</p>}
    </section>
    <section className="space-y-3 border-t border-port-border pt-4">
      <fieldset>
        <legend className="text-sm font-semibold text-port-text">Ideas start from</legend>
        {SOURCES.map(([id, label]) => (
          <label key={id} className="mt-2 flex items-center gap-2 text-sm text-port-text pointer-coarse:min-h-11">
            <input
              type="checkbox"
              checked={sources.includes(id)}
              onChange={(e) => patchForm(['sketchSet', 'sources'], e.target.checked ? [...sources, id] : sources.filter((source) => source !== id))}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <FormField label={`Explore: ${explorePercent}%`} labelClassName={labelCls}>
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          className="w-full pointer-coarse:min-h-11"
          value={explorePercent}
          onChange={(e) => patchForm(['sketchSet', 'explorePercent'], Number(e.target.value))}
        />
      </FormField>
      <p className="text-xs text-port-text-muted">
        This share of the ideas ignores what you liked before. It tries a part of your taste PortOS knows nothing about, or a board you have hardly used.
      </p>
      <FormField label="Notes for coming runs (optional, one per line)" labelClassName={labelCls}>
        <textarea
          className={`${inputCls} min-h-24`}
          value={notes}
          placeholder="Something the neighbours would complain about"
          onChange={(e) => patchForm(['sketchSet', 'notes'], e.target.value)}
        />
      </FormField>
      <p className="text-xs text-port-text-muted">
        The next run follows the first note instead of the starting points above, then removes it. Up to {SKETCH_NOTES_MAX} notes.
      </p>
    </section>
  </>);
}
