/**
 * Release destinations (#9287): one row per platform you post to, with the
 * per-release include checkbox, the account, and how posts there were received
 * across projects. Platforms that are off wait under More platforms.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import PublishPlatformsPanel from './PublishPlatformsPanel.jsx';
import PublishKitPanel from './PublishKitPanel.jsx';
import PublishPostingPanel from './PublishPostingPanel.jsx';

vi.mock('./PostReminder.jsx', () => ({ default: () => null }));
vi.mock('../../media/MediaJobsQueue.jsx', () => ({ default: () => null }));
// The thumbnail card reads the remembered lettering choice; unanswered unless a test needs it.
const settingsApi = vi.hoisted(() => ({ getSettings: () => new Promise(() => {}) }));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: () => settingsApi.getSettings(),
}));

// Publish cards and platform rows fold when done; open everything so a test sees the whole page.
const expandAll = () => { for (let b = screen.queryAllByRole('button', { expanded: false }); b.length; b = screen.queryAllByRole('button', { expanded: false })) b.forEach((x) => fireEvent.click(x)); };

vi.mock('../../../hooks/useDefaultModel', () => ({
  default: () => ({ mode: 'auto', providerId: '', model: '', effort: '', activeProvider: null, loading: false }),
  defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }),
}));

const publishing = (over = {}) => ({
  platforms: { x: { enabled: true, account: 'antic' }, reddit: { enabled: false, account: null } },
  history: { reddit: { posts: 2, good: 0, mixed: 0, poor: 2, notes: [{ notes: 'poorly received', reception: 'poor' }] } },
  setPlatform: vi.fn(async () => null),
  ...over,
});

describe('PublishPlatformsPanel: merged release destinations (#9287)', () => {
  it('explains why a separate Note is optional and allows explicit inclusion', () => {
    const p = publishing({ platforms: { substack: { enabled: true }, substackNotes: { enabled: true } }, enabledTargets: ['substack'], setTargetSkipped: vi.fn() });
    render(<PublishPlatformsPanel publishing={p} />);
    expect(screen.getByRole('checkbox', { name: 'Include Substack' })).toBeChecked();
    const note = screen.getByRole('checkbox', { name: 'Include Substack Notes' });
    expect(note).not.toBeChecked();
    expect(screen.getByText(/main Substack post can create a Note automatically/)).toBeVisible();
    fireEvent.click(note);
    expect(p.setTargetSkipped).toHaveBeenCalledWith('substackNotes', false);
    expect(p.setPlatform).not.toHaveBeenCalled();
  });

  it('lists enabled platforms with a per-release include checkbox and saves an account on blur', () => {
    const p = publishing({ enabledTargets: ['x'], setTargetSkipped: vi.fn(async () => true) });
    render(<PublishPlatformsPanel publishing={p} />);
    expect(screen.getByRole('checkbox', { name: 'Include X thread' })).toBeChecked();
    // A platform that is off globally has no include checkbox; it waits under More platforms.
    expect(screen.queryByRole('checkbox', { name: 'Include Reddit' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include X thread' }));
    expect(p.setTargetSkipped).toHaveBeenCalledWith('x', true);
    expect(p.setPlatform).not.toHaveBeenCalled();
    const account = screen.getByLabelText('X thread account');
    expect(account).toHaveValue('antic');
    fireEvent.change(account, { target: { value: 'gof_music' } });
    fireEvent.blur(account);
    expect(p.setPlatform).toHaveBeenCalledWith('x', { account: 'gof_music' });
  });

  it('counts genuine receipts only and agrees with posting status', () => {
    const p = publishing({ platforms: { x: { enabled: true }, reddit: { enabled: true } }, enabledTargets: ['x', 'reddit'] });
    render(<PublishPlatformsPanel publishing={p} project={{ id: 'mv-1', publishKit: {
      posts: { x: { reception: 'good' }, reddit: { postedAt: '2026-01-01' } },
    } }} />);
    expect(screen.getByText('2 of 2 included · 1 done')).toBeVisible();
    expect(screen.getByRole('option', { name: 'X thread · To do' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Reddit · Done' })).toBeInTheDocument();
  });

  it('turns a platform off for all releases from its row menu', () => {
    const p = publishing({ enabledTargets: ['x'] });
    render(<PublishPlatformsPanel publishing={p} />);
    fireEvent.click(screen.getByRole('button', { name: 'X thread options' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off X thread for all releases' }));
    expect(p.setPlatform).toHaveBeenCalledWith('x', { enabled: false });
  });

  it('turns an off platform on from More platforms', () => {
    const p = publishing({ enabledTargets: ['x'] });
    render(<PublishPlatformsPanel publishing={p} />);
    const more = screen.getByText(/^More platforms \(\d+\)$/).closest('details');
    expect(more).not.toHaveAttribute('open');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on Reddit' }));
    expect(p.setPlatform).toHaveBeenCalledWith('reddit', { enabled: true });
  });

  it('opens More platforms when no platform is on', () => {
    render(<PublishPlatformsPanel publishing={publishing({ platforms: { reddit: { enabled: false } }, enabledTargets: [] })} />);
    expect(screen.getByText(/^More platforms \(\d+\)$/).closest('details')).toHaveAttribute('open');
  });

  it('shows what earlier posts taught', () => {
    render(<PublishPlatformsPanel publishing={publishing()} />);
    expect(screen.getByText('2 posts · 2 poor')).toBeInTheDocument();
    expect(screen.getByText('Last note: poorly received')).toBeInTheDocument();
    expect(screen.getAllByText('No posts yet').length).toBeGreaterThan(0);
  });

  it('keeps the two artwork tools with their corresponding destinations, including skipped and unknown settings', () => {
    const project = { id: 'mp-grouping', name: 'Example Film', publishKit: {} };
    const publishKit = { composeThumbnail: vi.fn(), composeCover: vi.fn() };
    const initial = publishing({ platforms: { youtube: { enabled: true }, shorts: { enabled: true }, suno: { enabled: true }, sunoHook: { enabled: true }, distrokid: { enabled: true } },
      enabledTargets: ['youtube', 'shorts', 'suno', 'sunoHook', 'distrokid'], setTargetSkipped: vi.fn() });
    const panel = (value) => <PublishPlatformsPanel publishing={value} project={project} publishKit={publishKit} />;
    const { rerender } = render(panel(initial));
    const youtube = within(screen.getByRole('region', { name: 'YouTube publishing' }));
    const music = within(screen.getByRole('region', { name: 'Music services' }));
    expect(youtube.getByRole('checkbox', { name: 'Include YouTube', exact: true })).toBeChecked();
    expect(youtube.queryByRole('checkbox', { name: 'Include YouTube Shorts' })).toBeNull();
    for (const name of ['Suno', 'Suno Hook', 'DistroKid']) expect(music.getByRole('checkbox', { name: `Include ${name}`, exact: true })).toBeChecked();
    const thumbnail = youtube.getByRole('region', { name: 'YouTube thumbnail' });
    const cover = music.getByRole('region', { name: 'Cover art' });
    const field = within(thumbnail).getByLabelText(/Title on the thumbnail/);
    fireEvent.change(field, { target: { value: 'My pending artwork title' } });
    rerender(panel({ ...initial, enabledTargets: [] }));
    expect(youtube.getByRole('checkbox', { name: 'Include YouTube', exact: true })).not.toBeChecked();
    expect(youtube.getByRole('region', { name: 'YouTube thumbnail' })).toBe(thumbnail);
    expect(music.getByRole('region', { name: 'Cover art' })).toBe(cover);
    expect(within(thumbnail).getByLabelText(/Title on the thumbnail/)).toHaveValue('My pending artwork title');
    rerender(panel({ ...initial, platforms: null, enabledTargets: null }));
    expect(screen.getAllByRole('region', { name: 'YouTube thumbnail' })).toEqual([thumbnail]);
    expect(screen.getAllByRole('region', { name: 'Cover art' })).toEqual([cover]);
    expect(within(thumbnail).getByLabelText(/Title on the thumbnail/)).toHaveValue('My pending artwork title');
    expect(publishKit.composeThumbnail).not.toHaveBeenCalled();
    expect(publishKit.composeCover).not.toHaveBeenCalled();
  });

  it('does not reset unsaved artwork controls when posting becomes available after building the kit', () => {
    const initial = { id: 'mp-build-grouping', name: 'Example Film', publishKit: {} };
    const p = publishing({ platforms: { youtube: { enabled: true } }, enabledTargets: ['youtube'], setTargetSkipped: vi.fn(),
      drafts: {}, busy: {}, errors: {}, prepare: vi.fn(), discard: vi.fn(), recordPost: vi.fn() });
    const publishKit = { saveCopy: vi.fn(), composeThumbnail: vi.fn(), composeCover: vi.fn() };
    const board = project => <PublishPostingPanel publishing={p} project={project}>{renderPost =>
      <PublishPlatformsPanel publishing={p} project={project} publishKit={publishKit} renderPost={renderPost} save={publishKit.saveCopy} />}
    </PublishPostingPanel>;
    const { rerender } = render(board(initial));
    const thumbnail = screen.getByRole('region', { name: 'YouTube thumbnail' });
    const field = within(thumbnail).getByLabelText(/Title on the thumbnail/);
    fireEvent.change(field, { target: { value: 'Pending title before build' } });
    expect(screen.queryByRole('button', { name: 'Fill draft' })).toBeNull();
    rerender(board({ ...initial, publishKit: { builtAt: '2026-01-01', thumbnails: ['frame.jpg'] } }));
    expect(screen.getByRole('region', { name: 'YouTube thumbnail' })).toBe(thumbnail);
    expect(within(thumbnail).getByLabelText(/Title on the thumbnail/)).toHaveValue('Pending title before build');
    expect(screen.getByRole('button', { name: 'Fill draft' })).toBeVisible();
    expect(publishKit.composeThumbnail).not.toHaveBeenCalled();
  });

  it('renders nothing until the platforms load', () => {
    const { container } = render(<PublishPlatformsPanel publishing={publishing({ platforms: null })} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('PublishKitPanel copy per platform (#9287)', () => {
  const kitHook = { building: false, progress: 0, build: vi.fn(), drafting: false, saving: false, draftCopy: vi.fn(), saveCopy: vi.fn(), composeThumbnail: vi.fn(), clearThumbnail: vi.fn() };
  const project = { id: 'mv-1', renderHistoryId: 'rh', publishKit: { copy: { youtube: { title: 'T' }, reddit: { title: 'R' } }, copyDraftedAt: 'x' } };

  it('shows copy only for enabled platforms (YouTube too when Suno is on)', () => {
    render(<PublishKitPanel project={project} publishKit={kitHook} enabledTargets={['suno', 'x']} />);
    expandAll();
    expect(screen.getByText('YouTube', { selector: 'legend' })).toBeInTheDocument();
    expect(screen.getByText('X', { selector: 'legend' })).toBeInTheDocument();
    expect(screen.queryByText('Reddit', { selector: 'legend' })).toBeNull();
  });

  it('lets a Hook-only release save its caption', () => {
    render(<PublishKitPanel project={project} publishKit={kitHook} enabledTargets={['sunoHook']} />);
    expandAll();
    expect(screen.getByText('Suno Hook', { selector: 'legend' })).toBeInTheDocument();
    const caption = screen.getByLabelText('Caption');
    fireEvent.change(caption, { target: { value: 'My Hook' } });
    fireEvent.blur(caption);
    expect(kitHook.saveCopy).toHaveBeenCalledWith({ sunoHook: { caption: 'My Hook' } });
    expect(screen.queryByText('TikTok', { selector: 'legend' })).toBeNull();
  });

  it('shows no platform copy and holds the draft while the saved platforms are unknown', () => {
    render(<PublishKitPanel project={project} publishKit={kitHook} enabledTargets={null} />);
    expandAll();
    expect(screen.queryByText('YouTube', { selector: 'legend' })).toBeNull();
    expect(screen.queryByText(/Turn on a platform under Release destinations/)).toBeNull();
    expect(screen.getByRole('button', { name: /Redraft copy/ })).toBeDisabled();
  });

  it('holds the copy draft until a platform is on', () => {
    render(<PublishKitPanel project={project} publishKit={kitHook} enabledTargets={[]} />);
    expandAll();
    expect(screen.getByRole('button', { name: /Redraft copy/ })).toBeDisabled();
  });
});
