/** Curate a draft's ordered local images, preview its lead image and write alt text before saving. */
import { useState } from 'react';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker.jsx';
import XDraftAttachments, { X_DRAFT_MAX_IMAGES } from '../../x/XDraftAttachments.jsx';
import { campaignEvidence, campaignImage } from './campaignDrafts.js';

export default function CampaignDraftMedia({ project, draft, onChange, disabled }) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [evidenceId, setEvidenceId] = useState('');
  const [mediaError, setMediaError] = useState('');
  const evidence = campaignEvidence(project);
  const item = evidence.find(row => row.id === evidenceId);
  const attachments = draft.attachments;
  const full = attachments.length >= X_DRAFT_MAX_IMAGES;
  const addImage = ref => {
    const image = campaignImage(ref);
    if (!image || full || attachments.some(row => row.ref === ref)) {
      setMediaError('Choose a different supported gallery image. Each draft can hold up to four unique images.');
      return;
    }
    setMediaError('');
    onChange({ attachments: [...attachments, image] });
  };
  const moveImage = (from, to) => {
    const next = attachments.slice();
    const [image] = next.splice(from, 1);
    next.splice(to, 0, image);
    onChange({ attachments: next });
  };
  const lead = attachments[0];
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <h4 className="font-medium text-port-text">Choose evidence</h4>
        {evidence.length > 0 ? (
          <>
            <label className="block space-y-1 text-port-text-muted">
              <span>Saved making-of image</span>
              <select value={evidenceId} onChange={event => setEvidenceId(event.target.value)} disabled={disabled}
                className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text">
                <option value="">Choose a saved image…</option>
                {evidence.map(row => <option key={row.id} value={row.id}>{row.label || row.assetId} · {row.role || row.kind}</option>)}
              </select>
            </label>
            {item && (
              <div className="flex flex-wrap gap-3 rounded border border-port-border p-2">
                <img src={campaignImage(item.assetId).mediaUrl} alt={item.label || item.assetId} className="max-h-28 max-w-48 rounded object-contain" />
                <div className="min-w-0 flex-1 space-y-2">
                  {item.note && <p className="whitespace-pre-wrap wrap-anywhere text-port-text-muted">{item.note}</p>}
                  <button type="button" className="port-btn port-btn-secondary" disabled={disabled || full || attachments.some(row => row.ref === item.assetId)} onClick={() => addImage(item.assetId)}>Add this image</button>
                  {item.note && <button type="button" className="port-btn port-btn-secondary" disabled={disabled || draft.body.length + item.note.length + 2 > 4000}
                    onClick={() => onChange({ body: [draft.body, item.note].filter(Boolean).join('\n\n') })}>Use saved note in draft</button>}
                </div>
              </div>
            )}
          </>
        ) : <p className="text-port-text-muted">No saved making-of images on this release. Choose an actual project asset from your gallery instead.</p>}
        <button type="button" className="port-btn port-btn-secondary" disabled={disabled || full} onClick={() => setPickerOpen(true)}>Choose gallery image</button>
        <span className="ml-2 text-port-text-muted">{attachments.length}/{X_DRAFT_MAX_IMAGES} images</span>
        {mediaError && <p role="alert" className="text-port-error">{mediaError}</p>}
      </div>
      {lead && (
        <div className="space-y-1 rounded border border-port-border bg-port-bg p-3">
          <h4 className="font-medium">First image preview</h4>
          <img src={lead.mediaUrl} alt={lead.altText || lead.filename} className="mx-auto max-h-48 w-full max-w-80 object-contain" />
          <p className="text-port-text-muted">Check the lead at a small feed size: the subject and any text should still be readable. The actual X crop may differ.</p>
        </div>
      )}
      <XDraftAttachments attachments={attachments} editable disabled={disabled} onMove={moveImage}
        onRemove={index => onChange({ attachments: attachments.filter((_, i) => index !== i) })}
        onAltTextChange={(index, altText) => onChange({ attachments: attachments.map((row, i) => i === index ? { ...row, altText } : row) })} />
      <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)}
        onSelect={image => { addImage(image?.filename); setPickerOpen(false); }} excluded={attachments.map(row => row.ref)} />
    </div>
  );
}
