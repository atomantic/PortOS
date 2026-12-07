import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiSystem.js', () => ({ connectEidoverseResident: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => ({ addCosTask: vi.fn(async () => ({ success: true })) }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { addCosTask } from '../../services/apiAgents.js';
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
    await user.click(screen.getByText('How to connect PortOS'));
    expect(screen.getByText(/One of them is named Example Human, like your Eidoverse name\. PortOS did not join as you/)).toBeInTheDocument();
    expect(screen.queryByText(/grants its resident Owner automatically/)).not.toBeInTheDocument();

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
  });

  it.each([
    ['no attempt yet', undefined],
    ['an unreachable runtime', { status: 'skipped', reason: 'unavailable' }],
    ['an unknown reason', { status: 'skipped', reason: 'future-reason' }],
  ])('keeps the general guidance for %s', (_label, residentGrant) => {
    renderNotice({ error: grantRequired(), residentGrant });
    expect(screen.getByText(/grants its resident Owner automatically, as you/)).toBeInTheDocument();
  });
});
