import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));

import MediaGen, { TABS } from './MediaGen.jsx';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';

describe('<MediaGen>', () => {
  it('renders grouped section links on desktop and a grouped select on phones', async () => {
    render(
      <MemoryRouter initialEntries={['/media/image']}>
        <MediaGen />
      </MemoryRouter>,
    );
    await act(async () => {});

    const nav = screen.getByRole('navigation', { name: 'Media Gen sections' });
    const navQueries = within(nav);
    expect(navQueries.queryByRole('tablist')).toBeNull();
    const groups = [...nav.querySelectorAll('[role="group"]')];
    expect(groups).toHaveLength(3);
    expect(groups[0]).toHaveAccessibleName('Generate');
    expect(groups[1]).toHaveAccessibleName('Tools');
    expect(groups[2]).toHaveAccessibleName('Library');
    expect(navQueries.getAllByRole('link')).toHaveLength(TABS.length);
    const image = navQueries.getByRole('link', { name: 'Image', current: 'page' });
    expect(image).toHaveAttribute('href', '/media/image');
    expect(navQueries.getAllByRole('link', { current: 'page' })).toEqual([image]);
    const select = screen.getByRole('combobox', { name: 'Media Gen sections' });
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'Generate', 'Tools', 'Library',
    ]);
    expect(select).toHaveValue('image');
  });

  it('marks the Video link active on /media/video', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/media/video']}>
        <MediaGen />
      </MemoryRouter>,
    );
    await act(async () => {});

    const nav = screen.getByRole('navigation', { name: 'Media Gen sections' });
    const video = within(nav).getByRole('link', { name: 'Video', current: 'page' });
    expect(video).toHaveAttribute('href', '/media/video');
    expect(screen.getByRole('combobox', { name: 'Media Gen sections' })).toHaveValue('video');
    expect(container.querySelector('.flex-1.overflow-auto')).toBeTruthy();
  });
});

// Media Gen derives its tab bar from the nav manifest's `tabGroup: 'media'`
// (#6383) — this pins the id/label/order the page means to render, and that
// every manifest tab has a presentation entry (icon) in MediaGen.jsx, which
// would otherwise only surface as a thrown import-time error. The short
// "History" label comes from the manifest's `tabLabel`.
describe('MediaGen TABS ↔ nav manifest', () => {
  it('renders the media tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(TABS, [
      'image:Image', 'video:Video', 'avatar-studio:Avatar', 'runway:Runway', 'gif:GIF', 'prompt:Prompt', 'annotate:Annotate',
      'timeline:Timeline', 'gallery:Gallery', 'history:History', 'archive:Archive', 'collections:Collections',
    ]);
  });
});
