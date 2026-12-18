import { useNavigate } from '../../../lib/router/index.js';
import { LANGUAGE_LABELS } from '../codePanelLanguages';
import { dawTrackProjectPath } from './dawArrangement.js';
import { dawSessionPath, useDawSessionList } from './useDawSessionList.js';

export default function DawProjectLoader({ sessionId, showManage = true }) {
  const navigate = useNavigate();
  const { sessions, library, status } = useDawSessionList({ includeLibrary: true });
  const prompt = status === 'loading' ? 'Loading projects…' : status === 'error' ? 'Projects unavailable' : 'Open project…';

  return (
    <select
      aria-label="Open DAW project"
      className="port-studio-btn w-48 max-w-full min-w-0 self-center bg-port-bg"
      value=""
      onChange={(event) => {
        const id = event.currentTarget.value;
        if (id) navigate(id === 'manage' ? '/music/daw' : id.startsWith('track-') ? dawTrackProjectPath(id) : dawSessionPath(id));
      }}
    >
      <option value="" disabled>{prompt}</option>
      {sessions.filter(({ id }) => id !== sessionId).map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
      {library.length > 0 && <optgroup label="Existing tracks">
        {library.map(({ trackId, title, language }) => <option key={trackId} value={trackId}>{title}{language ? ` · ${LANGUAGE_LABELS[language] || language}` : ''}</option>)}
      </optgroup>}
      {showManage && <option value="manage">Manage projects…</option>}
    </select>
  );
}
