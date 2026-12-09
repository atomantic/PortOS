/**
 * Where you post (#9287): every platform is a toggle with an optional account,
 * and each row shows how posts there were received across projects.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PublishPlatformsPanel from './PublishPlatformsPanel.jsx';
import PublishKitPanel from './PublishKitPanel.jsx';

vi.mock('../../media/MediaJobsQueue.jsx', () => ({ default: () => null }));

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

describe('PublishPlatformsPanel (#9287)', () => {
  it('toggles platforms and saves an account on blur', () => {
    const p = publishing();
    render(<PublishPlatformsPanel publishing={p} />);
    expandAll();
    const reddit = screen.getByRole('checkbox', { name: 'Reddit' });
    expect(reddit).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'X thread' })).toBeChecked();
    fireEvent.click(reddit);
    expect(p.setPlatform).toHaveBeenCalledWith('reddit', { enabled: true });
    const account = screen.getByLabelText('X thread account');
    expect(account).toHaveValue('antic');
    fireEvent.change(account, { target: { value: 'gof_music' } });
    fireEvent.blur(account);
    expect(p.setPlatform).toHaveBeenCalledWith('x', { account: 'gof_music' });
    expect(screen.getByLabelText('Reddit account')).toBeDisabled();
  });

  it('shows what earlier posts taught', () => {
    render(<PublishPlatformsPanel publishing={publishing()} />);
    expandAll();
    expect(screen.getByText('2 posts · 2 poor')).toBeInTheDocument();
    expect(screen.getByText('Last note: poorly received')).toBeInTheDocument();
    expect(screen.getAllByText('No posts yet').length).toBeGreaterThan(0);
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
    expect(screen.queryByText(/Turn on a platform under Where you post/)).toBeNull();
    expect(screen.getByRole('button', { name: /Redraft copy/ })).toBeDisabled();
  });

  it('holds the copy draft until a platform is on', () => {
    render(<PublishKitPanel project={project} publishKit={kitHook} enabledTargets={[]} />);
    expandAll();
    expect(screen.getByRole('button', { name: /Redraft copy/ })).toBeDisabled();
  });
});
