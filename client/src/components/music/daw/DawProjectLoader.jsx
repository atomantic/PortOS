import { useNavigate } from '../../../lib/router/index.js';
import { dawSessionPath, useDawSessionList } from './useDawSessionList.js';

export default function DawProjectLoader({ sessionId }) {
  const navigate = useNavigate();
  const { sessions, status } = useDawSessionList();
  const prompt = status === 'loading' ? 'Loading projects…' : status === 'error' ? 'Projects unavailable' : 'Open project…';

  return (
    <select
      aria-label="Open DAW project"
      className="port-studio-btn w-48 max-w-full min-w-0 self-center bg-port-bg"
      value=""
      onChange={(event) => {
        const id = event.currentTarget.value;
        if (id) navigate(id === 'manage' ? '/music/daw' : dawSessionPath(id));
      }}
    >
      <option value="" disabled>{prompt}</option>
      {sessions.filter(({ id }) => id !== sessionId).map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
      <option value="manage">Manage projects…</option>
    </select>
  );
}
