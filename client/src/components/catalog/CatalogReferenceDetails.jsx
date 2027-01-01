import { useId } from 'react';
import useFieldDraft, { refuseFailed } from '../../hooks/useFieldDraft';
import { useSaveQueue } from '../../hooks/useSaveQueue';

export const ERAS = ['child', 'teen', 'adult', 'elder'];
const splitTags = (text) => text.split(',').map((tag) => tag.trim()).filter(Boolean);

/**
 * The title, look, age, era and tags of one reference. Each control saves as it changes, one save after
 * another: the server replaces `variant` and `tags` whole, so each save starts from the one before it.
 * `onSave(patch)` resolves the updated media row, or nothing after it reported a failure.
 */
export default function CatalogReferenceDetails({ media, forms, disabled, fieldClass, onEdit, onSave }) {
  const id = useId();
  const { value: library, save } = useSaveQueue(media.library, async (patch, current) => {
    const updated = await onSave(patch);
    return updated ? updated.library ?? { ...current, ...patch } : null;
  });
  const variant = library?.variant || {};
  const tags = library?.tags || [];
  const edit = (change) => { onEdit(); return refuseFailed(save(change)); };
  const editVariant = (patch) => edit((current) => ({ variant: { ...current?.variant, ...patch } }));

  const title = useFieldDraft(variant.label, (text) => {
    const label = text.trim() || undefined;
    if (label !== variant.label) return editVariant({ label });
  });
  const age = useFieldDraft(variant.age, (text) => editVariant({ age: text === '' ? undefined : Number(text) }));
  const tagList = useFieldDraft(tags.join(', '), (text) => {
    const next = splitTags(text);
    if (next.join(',') !== tags.join(',')) return edit(() => ({ tags: next }));
  });

  return (
    <details>
      <summary className="flex min-h-11 cursor-pointer items-center text-xs text-port-accent">Edit reference details</summary>
      <fieldset disabled={disabled} className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-2 text-xs disabled:opacity-50">
        <label htmlFor={`${id}-title`} className="col-span-full min-w-0 space-y-1"><span>Title</span>
          <input id={`${id}-title`} aria-label={`Title for ${media.mediaKey}`} maxLength={120} value={title.value} onChange={title.onChange} onBlur={title.onBlur}
            placeholder={media.caption || media.mediaKey} className={fieldClass} />
        </label>
        {forms.length > 0 && (
          <label htmlFor={`${id}-form`} className="min-w-0 space-y-1"><span>Age or look</span>
            <select id={`${id}-form`} aria-label={`Age or look for ${media.mediaKey}`} value={variant.formId || ''} className={fieldClass}
              onChange={(e) => {
                const form = forms.find((f) => f.id === e.target.value);
                const formAge = /^\d+$/.test(String(form?.age).trim()) ? Number(form.age) : undefined;
                if (formAge !== undefined) age.reset();
                editVariant({ formId: e.target.value || undefined, ...(formAge !== undefined ? { age: formAge, era: undefined } : {}) });
              }}>
              <option value="">Canonical</option>
              {forms.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </select>
          </label>
        )}
        <label htmlFor={`${id}-age`} className="min-w-0 space-y-1"><span>Age</span>
          <input id={`${id}-age`} aria-label={`Age for ${media.mediaKey}`} type="number" min="0" max="150" value={age.value} onChange={age.onChange} className={fieldClass}
            onBlur={(e) => { if (e.target.validity.valid) age.onBlur(); }} />
        </label>
        <label htmlFor={`${id}-era`} className="min-w-0 space-y-1"><span>Era</span>
          <select id={`${id}-era`} aria-label={`Era for ${media.mediaKey}`} value={variant.era || ''} className={fieldClass}
            onChange={(e) => editVariant({ era: e.target.value || undefined })}>
            <option value="">From age</option>
            {ERAS.map((era) => <option key={era} value={era}>{era}</option>)}
          </select>
        </label>
        <label htmlFor={`${id}-tags`} className="col-span-full min-w-0 space-y-1"><span>Tags (comma separated)</span>
          <input id={`${id}-tags`} aria-label={`Tags for ${media.mediaKey}`} value={tagList.value} onChange={tagList.onChange} onBlur={tagList.onBlur} placeholder="e.g. studio, winter" className={fieldClass} />
        </label>
      </fieldset>
    </details>
  );
}
