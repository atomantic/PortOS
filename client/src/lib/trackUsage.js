// Words for what uses a track: the delete confirm's question and the "Used in" line.

const MAX_NAMED = 5;

// In the order the delete question names them. `routes` links the kinds that have a page to open.
const KINDS = {
  'Music Video': { one: 'music video', many: 'music videos', route: '/music-video' },
  'saved cut of Music Video': { one: 'music video with a saved cut', many: 'music videos with saved cuts', route: '/music-video' },
  game: { one: 'game', many: 'games', route: '/game' },
  release: { one: 'release', many: 'releases' },
  'video project': { one: 'video project', many: 'video projects' },
  'Code Animation': { one: 'Code Animation', many: 'Code Animations' },
  // A generation job has no name to show, only its id.
  'unfinished music generation': { one: 'unfinished music generation', many: 'unfinished music generations', nameless: true },
};

const nameList = (rows) => {
  const names = rows.slice(0, MAX_NAMED).map((row) => row.name || 'Untitled');
  const rest = rows.length - names.length;
  return rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(', ');
};

/** One entry of the "Used in" line: its label, and the page to link when it has one. */
export function trackUserLink({ kind, id, name }) {
  const { route, nameless } = KINDS[kind] ?? {};
  const heading = `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
  return {
    label: nameless ? heading : `${heading} “${name || 'Untitled'}”`,
    to: route ? `${route}/${encodeURIComponent(id)}` : null,
  };
}

/** The delete confirm's question. A read still running (`{ checking: true }`) or failed (`{ unknown: true }`) says so, never "not used". */
export function deleteTrackPrompt(usage) {
  if (usage?.checking) return 'Delete track? Checking what uses it…';
  if (usage?.unknown) return 'Delete track? PortOS could not check what uses it.';
  const users = usage?.users ?? [];
  if (!users.length) return 'Delete track?';
  const sentences = Object.entries(KINDS).map(([kind, { one, many, nameless }]) => {
    const rows = users.filter((user) => user.kind === kind);
    if (!rows.length) return '';
    const subject = `${rows.length} ${rows.length === 1 ? `${one} uses` : `${many} use`} it`;
    return nameless ? ` ${subject}.` : ` ${subject}: ${nameList(rows)}.`;
  }).join('');
  const has = (...kinds) => users.some((user) => kinds.includes(user.kind));
  const consequences = [
    has('Music Video', 'saved cut of Music Video') && ' Music videos will be missing that audio until you choose another.',
    has('game') && ' Games will flag the missing track until you unbind it.',
    has('release') && ' Releases will need another song.',
  ].filter(Boolean).join('');
  return `Delete track?${sentences}${consequences}`;
}
