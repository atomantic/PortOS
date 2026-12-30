import { ownWrite } from '../../services/socketWriteOrigin.js';
import { useState } from 'react';
import ReviewerPicker from '../shotStudio/ReviewerPicker.jsx';
import { updateMusicVideoProject } from '../../services/apiMusicVideo.js';

/** The vision model a frame take's Check uses (`project.plateReviewer`). Saves on change. */
export default function PlateReviewerSetting({ project, onProjectUpdated }) {
  const [saving, setSaving] = useState(false);
  const save = (plateReviewer) => {
    setSaving(true);
    return updateMusicVideoProject(project.id, { plateReviewer }, ownWrite({ silent: false }))
      .then((next) => onProjectUpdated?.(next))
      .catch(() => {}) // request() already toasted
      .finally(() => setSaving(false));
  };
  return <ReviewerPicker id="mv-setup-plate-reviewer" label="Frame check" value={project.plateReviewer || null} onChange={save} disabled={saving} />;
}
