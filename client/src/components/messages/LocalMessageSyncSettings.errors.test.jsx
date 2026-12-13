import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import toast from '../ui/Toast';
import { checkImessageSetup } from '../../services/apiMessages.js';
import LocalMessageSyncSettings from './LocalMessageSyncSettings';

// A host-control refusal must reach the user as the server's own reason, not as a fixed guess.
const REFUSAL = 'Host control is not available to this caller';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LocalMessageSyncSettings failed setup check', () => {
  it('shows the server reason from a 403 setup check', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('/setup-check')
      ? Response.json({ error: REFUSAL, code: 'HOST_CONTROL_FORBIDDEN' }, { status: 403 })
      : Response.json({ imessage: {} }))));
    render(<LocalMessageSyncSettings
      domain="imessage"
      defaultInterval={30}
      getStatus={async () => ({ state: {} })}
      icon={() => null}
      heading="iMessage ingestion"
      description="Example"
      checkSetup={checkImessageSetup}
      syncNow={async () => ({ ok: true })}
      checkSuccessMessage={() => 'ok'}
      checkErrorMessage={() => 'Apple Messages not reachable'}
      syncSuccessMessage={() => 'synced'}
      syncErrorMessage={(result) => result?.error || 'Sync failed'}
      setupSuccess={() => null}
      setupError={(setup) => setup.error}
      metrics={() => []}
    />);

    fireEvent.click(await screen.findByRole('button', { name: /Check setup/ }));

    expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
    // request() already toasted the refusal; the component must not add a second, fixed toast.
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(errorToast).toHaveBeenCalledWith(REFUSAL);
    expect(screen.queryByText('Setup check failed')).not.toBeInTheDocument();
    expect(errorToast).not.toHaveBeenCalledWith('Setup check failed');
  });
});
