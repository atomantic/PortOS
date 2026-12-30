import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { imageTreatmentDefaults } from '../../../../server/lib/musicVideo/musicVideoImageTreatments.js';

const createFilmStillTreatment = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiFilm', async (importOriginal) => ({ ...(await importOriginal()), createFilmStillTreatment }));
const { default: FilmStillTreatment } = await import('./FilmStillTreatment.jsx');

it('previews the dated still, then files it as a new take and hands back the saved script', async () => {
  const work = { id: 'work-1' };
  createFilmStillTreatment.mockResolvedValue({ filename: 'dated.png', work });
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const revision = { id: 'wr-draft-1', contentHash: 'a'.repeat(64) };
  render(<FilmStillTreatment workId="work-1" shot={{ sceneId: 'door' }} take={{ name: 'Still 1', filename: 'door.png', src: '/data/images/door.png' }}
    render={{ revision, blocked: null, onSaved }} onClose={onClose} />);
  const add = screen.getByRole('button', { name: 'Add as new take' });
  const image = screen.getByRole('img', { name: 'Image treatment preview' });
  expect(screen.queryByRole('option', { name: 'None' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Exposure date'), { target: { value: '' } });
  expect(add).toBeDisabled();
  await waitFor(() => expect(image).toHaveAttribute('src', '/data/images/door.png'));
  fireEvent.change(screen.getByLabelText('Exposure date'), { target: { value: '1985-11-23' } });
  await waitFor(() => {
    const url = new URL(image.getAttribute('src'), 'https://example.invalid');
    expect(url.pathname).toBe('/api/writers-room/works/work-1/film/shots/door/image-treatment');
    expect(JSON.parse(url.searchParams.get('treatment'))).toMatchObject({ imageId: 'door.png', type: 'quartz', date: '1985-11-23' });
  });
  expect(createFilmStillTreatment).not.toHaveBeenCalled();
  fireEvent.click(add);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(work, revision));
  expect(createFilmStillTreatment).toHaveBeenCalledExactlyOnceWith('work-1', 'door', {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash, treatment: { ...imageTreatmentDefaults('quartz', 'door.png'), date: '1985-11-23' },
  }, { silent: true });
  expect(onClose).toHaveBeenCalled();
});
