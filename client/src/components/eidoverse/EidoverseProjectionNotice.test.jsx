import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiSystem.js', () => ({ connectEidoverseResident: vi.fn(), reclaimEidoverseWorldOwner: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => ({ addCosTask: vi.fn(async () => ({ success: true })) }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { addCosTask } from '../../services/apiAgents.js';
import { reclaimEidoverseWorldOwner } from '../../services/apiSystem.js';
import EidoverseProjectionNotice from './EidoverseProjectionNotice';

const grantRequired = (context) => ({ code: 'EIDOVERSE_WORLD_GRANT_REQUIRED', message: 'Original server message', ...(context ? { context } : {}) });
const renderNotice = (props) => render(
  <EidoverseProjectionNotice appId="example-app" world="garden" onRetry={vi.fn()} {...props} />,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Eidoverse projection notice', () => {
  it('explains an unbound imported owner from the refusal and hands the documented bind to the agent', async () => {
    const user = userEvent.setup();
    renderNotice({
      error: grantRequired({ residentGrant: { status: 'skipped', reason: 'imported-owner-unbound', importedName: 'Example Human' } }),
      residentGrant: { status: 'skipped', reason: 'not-owner' },
    });
    expect(screen.getByText(/owners came over from the old save without accounts/)).toBeInTheDocument();
    expect(screen.getByText(/Make your Eidoverse name/)).toBeInTheDocument();
    expect(screen.getByText('Example Human', { selector: 'em' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reclaim ownership' })).toBeEnabled();
    expect(screen.queryByText(/grants its resident Owner automatically/)).not.toBeInTheDocument();
    await user.click(screen.getByText('How to connect PortOS'));

    await user.click(screen.getByRole('button', { name: 'Resolve with agent' }));
    const [task] = addCosTask.mock.calls[0];
    expect(task).toMatchObject({ app: 'example-app', isInvestigation: true,
      description: 'Resolve Eidoverse resident setup (EIDOVERSE_WORLD_GRANT_REQUIRED, imported-owner-unbound)' });
    expect(task.prompt).toContain('WORLDS_DIR=<worlds dir> bun tools/operator/operator-repair.ts bind <world> <imported u-id> local:<name>');
    expect(task.prompt).toContain('stop the managed Eidoverse app through PortOS');
    expect(task.prompt).toMatch(/Never read, print, generate, or transmit credentials/);
    expect(task.prompt).toMatch(/quote the runtime’s exact refusal/);
    expect(task.prompt).not.toMatch(/do not change settings, grants/i);
  });

  it.each([
    ['not-owner', /Your Eidoverse name is not an owner of this world/, /make the resident an Owner in World Settings/],
    ['human-present', /grants its resident Owner as you once you leave the world/, /would take over your world tab\. Close the world tab/],
    ['no-sign-in', /has no Eidoverse name to grant its resident Owner as/, /Set My Eidoverse name in World controls/],
  ])('states the %s skip from world status', async (reason, summary, detail) => {
    const user = userEvent.setup();
    renderNotice({ error: { ...grantRequired(), code: 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED' }, residentGrant: { status: 'skipped', reason } });
    expect(screen.getByText(summary)).toBeInTheDocument();
    await user.click(screen.getByText('How to connect PortOS'));
    expect(screen.getByText(detail)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reclaim ownership' })).not.toBeInTheDocument();
  });

  it.each([
    ['no attempt yet', undefined],
    ['an unreachable runtime', { status: 'skipped', reason: 'unavailable' }],
    ['an unknown reason', { status: 'skipped', reason: 'future-reason' }],
  ])('keeps the general guidance for %s', (_label, residentGrant) => {
    renderNotice({ error: grantRequired(), residentGrant });
    expect(screen.getByText(/grants its resident Owner automatically, as you/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reclaim ownership' })).not.toBeInTheDocument();
  });

  const unbound = () => grantRequired({ residentGrant: { status: 'skipped', reason: 'imported-owner-unbound', importedName: 'Example Human' } });

  it('reclaims on one click and retries the projection', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    reclaimEidoverseWorldOwner.mockResolvedValueOnce({ status: 'applied' });
    renderNotice({ error: unbound(), onRetry });
    await user.click(screen.getByRole('button', { name: 'Reclaim ownership' }));
    expect(reclaimEidoverseWorldOwner).toHaveBeenCalledWith({ silent: true });
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('shows the runtime refusal verbatim and leaves the world unchanged from the client', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const reason = 'The account\'s identity u-example has records of its own in "garden"';
    reclaimEidoverseWorldOwner.mockRejectedValueOnce(Object.assign(new Error(reason), { code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED' }));
    renderNotice({ error: unbound(), onRetry });
    await user.click(screen.getByRole('button', { name: 'Reclaim ownership' }));
    expect(screen.getByRole('alert')).toHaveTextContent(reason);
    expect(onRetry).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reclaim ownership' })).toBeEnabled();
  });

  it('replaces the button with an update hint when the runtime has no reclaim command', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    reclaimEidoverseWorldOwner.mockRejectedValueOnce(Object.assign(
      new Error('This Eidoverse Worlds runtime does not offer owner reclaim yet. Update Eidoverse Worlds, then try again.'),
      { code: 'EIDOVERSE_MANAGED_IDENTITY_UNAVAILABLE' },
    ));
    renderNotice({ error: unbound(), onRetry });
    await user.click(screen.getByRole('button', { name: 'Reclaim ownership' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Update Eidoverse Worlds');
    expect(screen.queryByRole('button', { name: 'Reclaim ownership' })).not.toBeInTheDocument();
    expect(screen.getByText(/Make your Eidoverse name/)).toBeInTheDocument();
    expect(onRetry).not.toHaveBeenCalled();
  });
});
