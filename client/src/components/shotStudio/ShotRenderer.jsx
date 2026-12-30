// Where a frame or clip renders, and the choices that renderer takes.

import ImageModelField from '../imageGen/ImageModelField.jsx';
import { COMPACT_SELECT, RenderOnSelect, RenderOptionSelect } from '../media/RenderOnSelect.jsx';
import { ShotNotices } from './ShotFormParts.jsx';

/**
 * `renderer` is `{ id, value, options, onChange, label?, title?, disabled?, settings?, imageModel?, notices? }`:
 * - `options` are `{ value, label, disabled? }`.
 * - `settings` are the renderer's own choices (model, length, size), each `{ id, label, value, options, onChange, disabled? }`.
 * - `imageModel` is an image backend's model, `{ value, onChange, editing?, commit? }`. Its catalog follows the picked backend.
 */
export default function ShotRenderer({ renderer, children = null }) {
  const { id, value, options, onChange, label, title, disabled = false, settings = [], imageModel, notices } = renderer;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <RenderOnSelect id={id} label={label} value={value} title={title} disabled={disabled} options={options} onChange={onChange} />
      {settings.filter(Boolean).map((setting) => (
        <RenderOptionSelect key={setting.id} id={setting.id} label={setting.label} value={setting.value} onChange={setting.onChange} disabled={disabled || setting.disabled}>
          {setting.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </RenderOptionSelect>
      ))}
      {imageModel && (
        <ImageModelField id={`${id}-model`} mode={value} value={imageModel.value || null} disabled={disabled} editing={imageModel.editing}
          commit={imageModel.commit ?? 'change'} inline className={`${COMPACT_SELECT} flex-1`} onChange={imageModel.onChange} />
      )}
      {children}
      <ShotNotices notices={notices} />
    </div>
  );
}
