/** Rank a shot's saved takes into one review status. Rejected takes never count as a picture. */
export const FILM_SHOT_STATUSES = [
  { id: 'none', label: 'No picture' },
  { id: 'still', label: 'Still' },
  { id: 'clip', label: 'Clip' },
  { id: 'still-approved', label: 'Still approved' },
  { id: 'clip-approved', label: 'Clip approved' },
];

const RANK = Object.fromEntries(FILM_SHOT_STATUSES.map(({ id }, index) => [id, index]));

export function filmShotStatus(shot) {
  let best = 'none';
  for (const take of shot?.takes ?? []) {
    if (take.review === 'rejected') continue;
    const id = `${take.video ? 'clip' : 'still'}${take.review === 'approved' ? '-approved' : ''}`;
    if (RANK[id] > RANK[best]) best = id;
  }
  return best;
}

export const filmShotStatusLabel = (id) => FILM_SHOT_STATUSES.find(status => status.id === id)?.label ?? 'No picture';
