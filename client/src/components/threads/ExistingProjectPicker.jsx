/**
 * ExistingProjectPicker — searchable list of the Film screenplays, Music Video projects, Storyboards and Story
 * Builder stories an idea can be linked to (#25021). Each suite loads on its own, so one outage never blanks the rest.
 */

import { useEffect, useState } from 'react';
import EntityCombobox from '../EntityCombobox';
import { listWritersRoomWorks } from '../../services/apiWritersRoom.js';
import { listMusicVideoProjectPicker } from '../../services/apiMusicVideoProjects.js';
import { listStoryboards } from '../../services/apiStoryboards.js';
import { listStorySessionsPage } from '../../services/apiStoryBuilder.js';

const LIMIT = 200;
// The most the works endpoint returns in one page.
const FILM_LIMIT = 100;
const asRows = (page) => (Array.isArray(page) ? page : Array.isArray(page?.items) ? page.items : []);

// One entry per suite, in display order: `target` is the develop target kind, `name` reads a row's display name.
const SUITES = [
  { target: 'screenplay', label: 'Film', load: () => listWritersRoomWorks({ kind: 'screenplay', status: 'active', sort: 'recent', limit: FILM_LIMIT }, { silent: true }), name: (row) => row.title },
  { target: 'music-video', label: 'Music Video', load: () => listMusicVideoProjectPicker({ limit: LIMIT }, { silent: true }), name: (row) => row.name },
  { target: 'storyboard', label: 'Storyboard', load: () => listStoryboards({ silent: true }), name: (row) => row.name },
  { target: 'story-builder', label: 'Story Builder', load: () => listStorySessionsPage({ limit: LIMIT }, { silent: true }), name: (row) => row.title },
];

export default function ExistingProjectPicker({ onPick, busy }) {
  const [items, setItems] = useState([]);
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.allSettled(SUITES.map((suite) => suite.load())).then((results) => {
      if (!active) return;
      setFailed(results.filter((result) => result.status === 'rejected').length);
      setItems(results.flatMap((result, index) => {
        if (result.status !== 'fulfilled') return [];
        const suite = SUITES[index];
        return asRows(result.value).filter((row) => row?.id).map((row) => ({
          // Ids are only unique within a suite.
          id: `${suite.target}:${row.id}`, name: suite.name(row) || row.id, subtitle: suite.label, target: suite.target, targetId: row.id,
        }));
      }));
    });
    return () => { active = false; };
  }, []);

  return (
    <div className="basis-full space-y-1">
      <label htmlFor="develop-existing-project" className="sr-only">Link to an existing project</label>
      <EntityCombobox
        items={items}
        value={query}
        onChange={setQuery}
        onPick={onPick}
        busy={busy}
        inputId="develop-existing-project"
        noun="project"
        placeholder="Search Film, Music Video, Storyboard, Story Builder…"
        emptyNoItems="No projects yet."
      />
      {failed > 0 && <p className="text-xs text-port-warning">{failed} project list{failed > 1 ? 's' : ''} failed to load.</p>}
    </div>
  );
}
