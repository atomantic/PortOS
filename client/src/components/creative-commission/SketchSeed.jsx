/** What a sketch started from, with a link to each record, and a way to keep the look of a liked mashup. */
import { Fragment, useState } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';
import { threadRefUrl } from '../../lib/threadRefKinds';
import CombineMoodBoards from '../moodBoard/CombineMoodBoards';

const SEED_LABEL = { board: 'Mood board', mashup: 'Two boards mixed', idea: 'Your idea', unfinished: 'Unfinished', explore: 'Exploring' };

function refUrl({ kind, id }) {
  if (kind === 'mood-board') return `/mood-boards/${encodeURIComponent(id)}`;
  if (kind === 'taste-section') return '/digital-twin/taste';
  return threadRefUrl(kind, id, { catalogType: 'idea', workKind: 'screenplay' });
}

export default function SketchSeed({ sketch }) {
  const { seed, rating } = sketch;
  const [saving, setSaving] = useState(false);
  const navigate = useNavigate();
  if (!seed) return null;
  const boards = seed.refs.map(({ id, label }) => ({ id, name: label, hasStyle: true }));
  return (
    <>
      <p className="text-port-text-muted">
        {SEED_LABEL[seed.type]}:{' '}
        {seed.refs.map((ref, index) => (
          <Fragment key={ref.id}>
            {index > 0 && ' + '}
            <Link to={refUrl(ref)} className="text-port-accent hover:underline">{ref.label}</Link>
          </Fragment>
        ))}
      </p>
      {seed.type === 'mashup' && rating === 'good' && (
        <button type="button" onClick={() => setSaving(true)} className="port-btn port-btn-secondary self-start">Save as mood board</button>
      )}
      {saving && <CombineMoodBoards boards={boards} pair={boards} onClose={() => setSaving(false)} onCreated={(board) => navigate(`/mood-boards/${board.id}`)} />}
    </>
  );
}
