import ImportedSourceTrustBanner from '../../ui/ImportedSourceTrustBanner.jsx';
import { trustImportedMusicVideoSource } from '../../../services/apiMusicVideo.js';

/** Trust is local to this installation and does not itself start source execution. */
export default function ImportedSourceTrust({ project, onTrusted }) {
  if (!project?.importedCodeInert) return null;
  return <ImportedSourceTrustBanner recordId={project.id} className="mb-4"
    description="Review the code or document source before trusting it. Trusting it allows the preview to run immediately and permits later renders to execute it on this installation."
    onTrust={async () => onTrusted(await trustImportedMusicVideoSource(project.id, { silent: true }))} />;
}
