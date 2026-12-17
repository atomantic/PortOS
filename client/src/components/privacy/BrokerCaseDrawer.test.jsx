import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BrokerCaseDrawer from './BrokerCaseDrawer.jsx';
import { MemoryRouter } from '../../lib/router/index.js';

// Pins the blocked-case contract: an explainer with a manual-check link built
// from the revealed identity evidence's search_url (#8333), an "I'm listed" (→ found) action, and NO
// "Mark done" (blocked → submitted is not a legal server transition).

const broker = { id: 'rad', name: 'Radaris', tier: 2, optout: { url: 'https://rad/optout', playbook: ['step one'] } };

const renderDrawer = (caseData, props = {}) => {
  const onTransition = vi.fn();
  render(
    <MemoryRouter>
      <BrokerCaseDrawer open caseData={caseData} broker={broker} onClose={() => {}} onTransition={onTransition} {...props} />
    </MemoryRouter>,
  );
  return { onTransition };
};

describe('BrokerCaseDrawer — blocked case', () => {
  const blockedCase = {
    id: 'b1', brokerId: 'rad', brokerName: 'Radaris', state: 'blocked',
    evidence: { match_basis: 'antibot_wall' },
    identityEvidence: { sealed: true, listingCount: 0 },
  };
  const identity = { search_url: 'https://rad/p/Jane/Doe/' };

  it('shows the manual-check explainer with the filled search URL', () => {
    renderDrawer(blockedCase, { identity });
    expect(screen.getByText(/blocks automated checks/i)).toBeTruthy();
    const link = screen.getByRole('link', { name: /check manually in your browser/i });
    expect(link.getAttribute('href')).toBe('https://rad/p/Jane/Doe/');
  });

  it('offers "I\'m listed" (→ found) and no "Mark done"', () => {
    const { onTransition } = renderDrawer(blockedCase);
    expect(screen.queryByRole('button', { name: /mark done/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /i'm listed/i }));
    expect(onTransition).toHaveBeenCalledWith(blockedCase, 'found');
  });

  it('omits the manual-check link while no identity evidence is revealed', () => {
    renderDrawer(blockedCase);
    expect(screen.getByText(/blocks automated checks/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /check manually in your browser/i })).toBeNull();
  });
});

describe('BrokerCaseDrawer — sealed identity evidence (#8333)', () => {
  const foundCase = {
    id: 'f1', brokerId: 'rad', brokerName: 'Radaris', state: 'found',
    evidence: { match_basis: 'name+location' },
    identityEvidence: { sealed: true, listingCount: 1 },
  };

  it('renders revealed listing links and erases only after the inline confirm', () => {
    const onEraseEvidence = vi.fn();
    renderDrawer(foundCase, {
      identity: { matched_name: 'Example Person', listing_urls: ['https://rad/p/example'] },
      onEraseEvidence,
    });
    expect(screen.getByRole('link', { name: /rad\/p\/example/ }).getAttribute('href')).toBe('https://rad/p/example');
    fireEvent.click(screen.getByRole('button', { name: /erase identity evidence/i }));
    expect(onEraseEvidence).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^erase$/i }));
    expect(onEraseEvidence).toHaveBeenCalledWith(foundCase);
  });

  it('preserves the erase trigger and restores keyboard focus after Cancel', async () => {
    const user = userEvent.setup();
    const onEraseEvidence = vi.fn();
    const props = { open: true, caseData: foundCase, broker, onEraseEvidence };
    const { rerender } = render(<BrokerCaseDrawer {...props} />);
    const matchBasis = screen.getByText('Match basis: name+location');
    const trigger = screen.getByRole('button', { name: 'Erase identity evidence' });

    trigger.focus();
    await user.keyboard('{Enter}');

    expect(trigger.isConnected).toBe(true);
    expect(screen.queryByRole('button', { name: 'Erase identity evidence' })).toBeNull();
    expect(screen.getByText('Match basis: name+location')).toBe(matchBasis);
    const confirmation = screen.getByRole('group', { name: 'Confirm erasing identity evidence' });
    expect(confirmation).toHaveFocus();

    rerender(<BrokerCaseDrawer {...props} identity={{ matched_name: 'Example Person' }} />);
    expect(screen.getByText('Matched: Example Person')).toBeTruthy();
    expect(confirmation).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Erase', exact: true })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(screen.getByRole('button', { name: 'Erase identity evidence' })).toBe(trigger);
    expect(trigger).toHaveFocus();
    expect(confirmation.isConnected).toBe(false);
    expect(onEraseEvidence).not.toHaveBeenCalled();
  });

  it('offers no erase control once the evidence is gone', () => {
    renderDrawer({ ...foundCase, identityEvidence: null }, { onEraseEvidence: vi.fn() });
    expect(screen.queryByRole('button', { name: /erase identity evidence/i })).toBeNull();
    expect(screen.getByText(/no listing urls recorded/i)).toBeTruthy();
  });
});

describe('BrokerCaseDrawer — human task case', () => {
  it('offers "Mark done" (→ submitted) and no blocked explainer', () => {
    const kase = { id: 'h1', brokerId: 'rad', brokerName: 'Radaris', state: 'human_task_queued', evidence: {} };
    const { onTransition } = renderDrawer(kase);
    expect(screen.queryByText(/blocks automated checks/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /mark done/i }));
    expect(onTransition).toHaveBeenCalledWith(kase, 'submitted');
  });
});

describe('BrokerCaseDrawer — server allowedTransitions gating (issue #2417)', () => {
  it('renders only actions whose target is in the server-supplied allowedTransitions', () => {
    // A blocked case whose server list omits `found` must NOT render "I'm listed"
    // even though the curated presentation table lists it — the UI can only offer
    // what the server says is legal.
    renderDrawer({
      id: 'b1', brokerId: 'rad', brokerName: 'Radaris', state: 'blocked',
      allowedTransitions: ['not_found', 'human_task_queued'],
      evidence: { match_basis: 'antibot_wall' },
    });
    expect(screen.queryByRole('button', { name: /i'm listed/i })).toBeNull();
    expect(screen.getByRole('button', { name: /dismiss/i })).toBeTruthy();
  });

  it('renders both curated actions when the server list allows them', () => {
    renderDrawer({
      id: 'b1', brokerId: 'rad', brokerName: 'Radaris', state: 'blocked',
      allowedTransitions: ['found', 'not_found', 'human_task_queued'],
      evidence: { match_basis: 'antibot_wall' },
    });
    expect(screen.getByRole('button', { name: /i'm listed/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /dismiss/i })).toBeTruthy();
  });
});

describe('BrokerCaseDrawer — next human step', () => {
  it('links an email case with a waiting draft to Comms and labels codes plainly', () => {
    renderDrawer({ id: 'e1', brokerId: 'rad', state: 'optout_in_progress', channel: 'email', reason: 'some_new_code', evidence: { draftId: 'd1' } });
    expect(screen.getByRole('link', { name: /open drafts in comms/i }).getAttribute('href')).toBe('/messages/drafts');
    expect(screen.getByText('Email')).toBeTruthy();
    expect(screen.getByText('Some new code')).toBeTruthy();
    expect(screen.queryByText('some_new_code')).toBeNull();
  });

  it('offers the confirmation link only for an http(s) URL on a verifying case', () => {
    const kase = { id: 'v1', brokerId: 'rad', state: 'verification_pending', evidence: {}, identityEvidence: { sealed: true, listingCount: 0 } };
    const { unmount } = render(
      <MemoryRouter><BrokerCaseDrawer open caseData={kase} broker={broker} onClose={() => {}} identity={{ verification_url: 'https://rad/confirm?t=1' }} /></MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /open the broker's confirmation link/i }).getAttribute('href')).toBe('https://rad/confirm?t=1');
    unmount();
    renderDrawer(kase, { identity: { verification_url: 'javascript:alert(1)' } });
    expect(screen.queryByRole('link', { name: /confirmation link/i })).toBeNull();
    expect(screen.getByText(/waiting on the broker's confirmation email/i)).toBeTruthy();
  });
});
