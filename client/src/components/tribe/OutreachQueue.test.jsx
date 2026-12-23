import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

vi.mock('../../services/apiTribe.js', () => ({
  getTribeOutreach: vi.fn(),
  generateTribeOutreachDraft: vi.fn(),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import { getTribeOutreach } from '../../services/apiTribe.js';
import OutreachQueue from './OutreachQueue';
import { MemoryRouter } from '../../lib/router/index.js';

const thread = (source, personName, canDraft) => ({
  conversationKey: `k-${source}`, personId: 'p1', personName, source, canDraft, daysAgo: 2, snippet: 'ping',
});

describe('OutreachQueue draft affordance', () => {
  it('links a Gmail row to the inbox and keeps Draft reply on chat rows', async () => {
    getTribeOutreach.mockResolvedValue({ threads: [
      thread('gmail', 'Example Mail', false),
      thread('imessage', 'Example Chat', true),
      thread('signal', 'Example Signal', true),
    ] });
    render(<MemoryRouter><OutreachQueue /></MemoryRouter>);
    const rowOf = async (name) => within((await screen.findByText(name)).closest('div.rounded'));

    const mail = await rowOf('Example Mail');
    expect(mail.queryByRole('button', { name: 'Draft reply' })).toBeNull();
    expect(mail.getByRole('link', { name: 'Open in Messages' }).getAttribute('href')).toBe('/messages/inbox');
    for (const name of ['Example Chat', 'Example Signal']) {
      expect((await rowOf(name)).getByRole('button', { name: 'Draft reply' })).toBeTruthy();
    }
  });
});
