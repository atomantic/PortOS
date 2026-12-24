import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, createMemoryRouter, RouterProvider, useLocation, useSearchParams } from '../lib/router/index.js';

vi.mock('../services/apiTribe.js', () => ({
  getTribePeople: vi.fn(() => Promise.resolve({ people: [] })),
  createTribePerson: vi.fn(),
  getTribeOutreach: vi.fn(() => Promise.resolve({ threads: [] })),
  createTribeTouchpoint: vi.fn(),
  updateTribePerson: vi.fn(),
  deleteTribePerson: vi.fn(() => Promise.resolve({ success: true })),
  getTribeDuplicateIdentifiers: vi.fn(() => Promise.resolve({ emails: [], phones: [] })),
  getTribeMemoryLinks: vi.fn(() => Promise.resolve({ links: [] })),
  getTribeTouchpoints: vi.fn(() => Promise.resolve({ touchpoints: [] })),
}));
vi.mock('../services/apiMemory.js', () => ({
  getMemories: vi.fn(() => Promise.resolve({ memories: [] })),
}));

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import Tribe from './Tribe';
import {
  getTribePeople,
  createTribePerson,
  createTribeTouchpoint,
  updateTribePerson,
  getTribeDuplicateIdentifiers,
  getTribeMemoryLinks,
  getTribeTouchpoints,
  getTribeOutreach,
  deleteTribePerson,
} from '../services/apiTribe.js';
import { getMemories } from '../services/apiMemory.js';
import socket from '../services/socket';

afterEach(() => {
  vi.useRealTimers();
});

// Surfaces the current URL (path + search) so tests can assert deep-link state.
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

const renderAt = (entry) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Tribe />
      <LocationProbe />
    </MemoryRouter>
  );

const isoDaysAgo = (days) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString().slice(0, 10);
};

// Obviously-fake people covering each cadence state.
const PEOPLE = [
  { id: 'p1', name: 'Example Person', ring: 'tribe', cadenceDays: 45, lastContact: isoDaysAgo(200) }, // overdue
  { id: 'p2', name: 'Sample Neighbor', ring: 'core', cadenceDays: 21, lastContact: isoDaysAgo(18) }, // soon (3d left)
  { id: 'p3', name: 'Placeholder Pal', ring: 'tribe', cadenceDays: 45, lastContact: isoDaysAgo(1) }, // steady
];

describe('Tribe deep-linkable tabs', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    getTribePeople.mockResolvedValue({ people: [] });
    // localStorage is used for the legacy-import path; keep it empty.
    window.localStorage.clear();
  });

  it('opens the tab named in the URL (?tab=focus)', async () => {
    renderAt('/tribe?tab=focus');
    // FocusPanel is the only tab that renders the "Energy Mix" panel.
    expect(await screen.findByText('Energy Mix')).toBeTruthy();
  });

  it('falls back to the default Care Queue tab for an unknown tab value', async () => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    renderAt('/tribe?tab=bogus');
    // The Care Queue leads with the care filter bar and Touch buttons; the
    // Circle tab's search field is not on the first screen.
    expect(await screen.findByRole('group', { name: 'Care filter' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Touch/ }).length).toBeGreaterThan(0);
    expect(screen.queryByPlaceholderText('Search relationships')).toBeNull();
  });

  it('writes the active tab to the URL when a tab is selected', async () => {
    renderAt('/tribe');
    await screen.findByRole('tab', { name: /Focus/i });
    fireEvent.click(screen.getByRole('tab', { name: /Focus/i }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?tab=focus')
    );
  });

  it('omits the default tab from the URL when returning to the Care Queue', async () => {
    renderAt('/tribe?tab=focus');
    await screen.findByText('Energy Mix');
    fireEvent.click(screen.getByRole('tab', { name: /Care Queue/i }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe')
    );
  });

  it('preserves a non-default tab when the Add action fires a functional update', async () => {
    // "Add" calls startNewRelationship, which uses a functional setActiveTab
    // updater that keeps the current tab unless it is focus/map. On Circle it must
    // resolve against the fresh URL and stay on circle — not fall back to care.
    renderAt('/tribe?tab=circle');
    await screen.findByRole('button', { name: 'Add' });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?tab=circle')
    );
  });
});

describe('Tribe create actions', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    window.localStorage.clear();
  });

  it('starts a new relationship from the header Add only while the roster is empty', async () => {
    getTribePeople.mockResolvedValue({ people: [] });
    renderAt('/tribe?tab=circle');
    expect(await screen.findByText('No relationships yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Relationship' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'New Relationship' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New relationship' })).toBeNull();
  });

  it('requires a name before saving a new relationship', async () => {
    getTribePeople.mockResolvedValue({ people: [] });
    renderAt('/tribe?tab=circle');
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(screen.getByLabelText(/Name/)).toBeRequired();
    expect(createTribePerson).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: '  Example Person  ' } });
    expect(save).toBeEnabled();
    createTribePerson.mockResolvedValueOnce({ id: 'new-person', name: 'Example Person' });
    fireEvent.click(save);
    await waitFor(() => expect(createTribePerson).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Example Person' }), { silent: true },
    ));
    expect(createTribePerson).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'Unnamed person' }), expect.anything());
  });

  it('offers the form plus action when editing an existing relationship', async () => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    renderAt('/tribe?person=p2');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('tab=circle'));
    expect(screen.getByRole('heading', { name: 'Relationship' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New relationship' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
});

describe('Tribe care filter', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    window.localStorage.clear();
  });

  it('filters the care queue to overdue people when the Needs Care tile is clicked', async () => {
    renderAt('/tribe');
    await screen.findByText('Example Person');
    fireEvent.click(screen.getByRole('button', { name: /^Needs Care \d/ }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?status=overdue')
    );
    expect(screen.getByText('Example Person')).toBeTruthy();
    expect(screen.queryByText('Placeholder Pal')).toBeNull();
    expect(screen.queryByText('Sample Neighbor')).toBeNull();
  });

  it('clears the filter when the active tile is clicked again', async () => {
    renderAt('/tribe?status=overdue');
    await screen.findByText('Example Person');
    fireEvent.click(screen.getByRole('button', { name: /^Needs Care \d/ }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe')
    );
    expect(await screen.findByText('Placeholder Pal')).toBeTruthy();
  });

  it('routes the Coming Up tile into the care tab from another tab', async () => {
    renderAt('/tribe?tab=circle');
    await screen.findByPlaceholderText('Search relationships');
    fireEvent.click(screen.getByRole('button', { name: /^Coming Up \d/ }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?status=soon')
    );
    expect(await screen.findByText('Sample Neighbor')).toBeTruthy();
    expect(screen.queryByText('Example Person')).toBeNull();
  });

  it('applies a deep-linked status filter to the Circle roster', async () => {
    renderAt('/tribe?tab=circle&status=overdue');
    expect(await screen.findByText('Example Person')).toBeTruthy();
    expect(screen.queryByText('Placeholder Pal')).toBeNull();
  });

  it('records a manual touch on the local calendar date', async () => {
    vi.setSystemTime(new Date(2026, 0, 1, 20));
    createTribeTouchpoint.mockResolvedValue({ id: 'touch-1', person: { ...PEOPLE[0], lastContact: '2026-01-01' } });

    renderAt('/tribe');
    await screen.findByText('Example Person');
    fireEvent.click(screen.getAllByRole('button', { name: 'Touch' })[0]);

    await waitFor(() => expect(createTribeTouchpoint).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ localDate: '2026-01-01' }),
      { silent: true },
    ));
    expect(await screen.findByText('Last 2026-01-01')).toBeTruthy();
  });

  it('keeps the page mounted while a tribe:changed reload is in flight', async () => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    renderAt('/tribe');
    const card = await screen.findByText('Example Person');

    let release;
    getTribePeople.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const handler = socket.on.mock.calls.find(([event]) => event === 'tribe:changed')[1];
    act(() => { handler(); });

    // A reload must not swap the body for the spinner (that unmounted
    // OutreachQueue drafts and the sub-panels on every save).
    expect(screen.queryByText('Loading Tribe')).toBeNull();
    expect(card.isConnected).toBe(true);

    await act(async () => { release({ people: PEOPLE }); });
    expect(card.isConnected).toBe(true);
  });
});

/**
 * #98 part C: other pages deep-link a person here via `?person=<id>`. On load (and whenever the
 * param changes) the page takes the exact path a click on the person's own
 * `ContactCard` takes (`selectContact`) — switch to Circle, populate the
 * form — and scrolls that card into view. An id nothing recognizes (a
 * deleted person, or someone else's stale bookmark) is silently ignored:
 * PortOS never toasts an error for it.
 */
describe('Tribe person deep link (#98 part C)', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    window.localStorage.clear();
  });

  it('selects the named person, switches to Circle, and opens the form on their record', async () => {
    renderAt('/tribe?person=p2');

    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('tab=circle'));
    expect(screen.getByLabelText('Name')).toHaveValue('Sample Neighbor');
    // Circle-only content — proves the tab actually switched, not just the draft.
    expect(screen.getByPlaceholderText('Search relationships')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Relationship' })).toBeInTheDocument();
  });

  it('omits lastContact from the update unless the user edited it (#15356)', async () => {
    updateTribePerson.mockResolvedValue({ ...PEOPLE[1] });
    renderAt('/tribe?person=p2');
    // Wait for the deep link to select the person; editing earlier hits the blank create form.
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Sample Neighbor'));
    const notes = screen.getByLabelText('Notes');
    fireEvent.change(notes, { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateTribePerson).toHaveBeenCalledTimes(1));
    expect(updateTribePerson.mock.calls[0][1]).not.toHaveProperty('lastContact');

    fireEvent.change(screen.getByLabelText('Last Contact'), { target: { value: '2020-01-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateTribePerson).toHaveBeenCalledTimes(2));
    expect(updateTribePerson.mock.calls[1][1]).toMatchObject({ lastContact: '2020-01-02' });
  });

  describe('when the person changes elsewhere', () => {
    const opened = { ...PEOPLE[1], notes: 'Old note', phones: ['+15555550100'], nextMove: '' };
    const changedElsewhere = { ...opened, notes: 'New note', phones: ['+15555550100', '+15555550101'], relationship: 'Neighbor' };
    const people = (person) => ({ people: [PEOPLE[0], person, PEOPLE[2]] });
    const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    beforeEach(async () => {
      updateTribePerson.mockReset();
      socket.on.mockClear();
      getTribePeople.mockResolvedValue(people(opened));
      renderAt('/tribe?person=p2');
      await waitFor(() => expect(screen.getByLabelText('Notes')).toHaveValue('Old note'));
    });

    const reload = async () => {
      getTribePeople.mockResolvedValue(people(changedElsewhere));
      const handler = socket.on.mock.calls.find(([event]) => event === 'tribe:changed')[1];
      await act(async () => { handler(); });
    };

    it('shows the new values in a form without unsaved changes', async () => {
      await reload();
      await waitFor(() => expect(screen.getByLabelText('Notes')).toHaveValue('New note'));
      expect(screen.getByLabelText('Phone numbers')).toHaveValue('+15555550100, +15555550101');
      fireEvent.click(screen.getByText('Example Person'));
      expect(screen.queryByText('Discard unsaved relationship changes?')).toBeNull();
      expect(screen.getByLabelText('Name')).toHaveValue('Example Person');
      await act(async () => {});
    });

    it('sends only the edited field, also before the change has arrived', async () => {
      updateTribePerson.mockResolvedValue({ ...changedElsewhere, nextMove: 'Call' });
      type('Next Move', 'Call');
      save();
      await waitFor(() => expect(updateTribePerson).toHaveBeenCalledWith('p2', { nextMove: 'Call' }, { silent: true }));
      await waitFor(() => expect(screen.getByLabelText('Notes')).toHaveValue('New note'));
    });

    it('keeps the unsaved text and saves only that', async () => {
      type('Notes', 'My own note');
      await reload();
      await waitFor(() => expect(screen.getByLabelText('Relationship')).toHaveValue('Neighbor'));
      expect(screen.getByLabelText('Notes')).toHaveValue('My own note');
      updateTribePerson.mockResolvedValue({ ...changedElsewhere, notes: 'My own note' });
      save();
      await waitFor(() => expect(updateTribePerson).toHaveBeenCalledWith('p2', { notes: 'My own note' }, { silent: true }));
    });

    it('still clears the notes and the phone numbers, and drops the question that the save settled', async () => {
      updateTribePerson.mockResolvedValue({ ...opened, notes: '', phones: [] });
      type('Notes', '');
      type('Phone numbers', '');
      fireEvent.click(screen.getByText('Example Person'));
      expect(screen.getByText('Discard unsaved relationship changes?')).toBeInTheDocument();
      save();
      await waitFor(() => expect(updateTribePerson).toHaveBeenCalledWith('p2', { notes: '', phones: [] }, { silent: true }));
      await waitFor(() => expect(screen.queryByText('Discard unsaved relationship changes?')).toBeNull());
    });

    it('keeps what is typed while a save runs', async () => {
      let answer;
      updateTribePerson.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      type('Notes', 'First part');
      save();
      type('Notes', 'First part and more');
      await act(async () => { answer({ ...changedElsewhere, notes: 'First part' }); });
      expect(screen.getByLabelText('Notes')).toHaveValue('First part and more');
      updateTribePerson.mockResolvedValue({ ...changedElsewhere, notes: 'First part and more' });
      save();
      await waitFor(() => expect(updateTribePerson).toHaveBeenLastCalledWith('p2', { notes: 'First part and more' }, { silent: true }));
    });
  });

  it('scrolls the matching card into view', async () => {
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    renderAt('/tribe?person=p2');

    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
    scrollSpy.mockRestore();
  });

  it('re-applies when the person param changes to a different id, without remounting the page', async () => {
    // `MemoryRouter`'s `initialEntries` is read once at construction, so
    // exercising a real in-place param change needs an in-tree navigator
    // rather than a fresh `render`/`rerender` with different entries.
    function ChangePersonButton() {
      const [, setPersonParams] = useSearchParams();
      return (
        <button type="button" onClick={() => setPersonParams({ person: 'p2' })}>
          Switch to p2
        </button>
      );
    }
    render(
      <MemoryRouter initialEntries={['/tribe?person=p1']}>
        <Tribe />
        <ChangePersonButton />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Example Person'));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to p2' }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Sample Neighbor'));
  });

  it('ignores an id the roster does not recognize, with no error toast and no tab switch', async () => {
    renderAt('/tribe?person=does-not-exist');

    await screen.findByRole('group', { name: 'Care filter' }); // stayed on the default Care Queue tab
    expect(screen.queryByPlaceholderText('Search relationships')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Tribe shared-identifier banner (#5908)', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    getTribeDuplicateIdentifiers.mockReset();
    window.localStorage.clear();
  });

  it('renders nothing when the report comes back clean', async () => {
    getTribeDuplicateIdentifiers.mockResolvedValue({ emails: [], phones: [] });
    renderAt('/tribe');
    await screen.findByText('Example Person');
    expect(screen.queryByText(/shared contact info/i)).toBeNull();
  });

  it('names the colliding people for a shared email', async () => {
    getTribeDuplicateIdentifiers.mockResolvedValue({
      emails: [{ identifier: 'shared@example.com', people: [{ id: 'p1', name: 'Example Person' }, { id: 'p2', name: 'Sample Neighbor' }] }],
      phones: [],
    });
    renderAt('/tribe');

    expect(await screen.findByText(/shared contact info/i)).toBeTruthy();
    expect(screen.getByText('shared@example.com')).toBeTruthy();
    expect(screen.getByText(/Example Person and Sample Neighbor/)).toBeTruthy();
  });

  it('dismisses on click and does not reappear until the next fetch', async () => {
    getTribeDuplicateIdentifiers.mockResolvedValue({
      emails: [{ identifier: 'shared@example.com', people: [{ id: 'p1', name: 'Example Person' }, { id: 'p2', name: 'Sample Neighbor' }] }],
      phones: [],
    });
    renderAt('/tribe');
    await screen.findByText(/shared contact info/i);

    fireEvent.click(screen.getByRole('button', { name: /dismiss shared contact info/i }));
    expect(screen.queryByText(/shared contact info/i)).toBeNull();
    // Nothing after the dismiss awaits, and the sibling OutreachQueue's mount
    // fetch is still in flight: when it resolves between this line and cleanup,
    // its setState lands outside act() and setup.js fails the run. Observed once
    // in a full-suite pass while chasing #7448. Settling at the END is the idiom
    // setup.js prescribes for a test that has no later await to ride on.
    await act(async () => {});
  });
});

describe('Tribe memory links panel — failed reads', () => {
  beforeEach(() => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    window.localStorage.clear();
  });
  afterEach(() => {
    getTribeMemoryLinks.mockResolvedValue({ links: [] });
    getMemories.mockResolvedValue({ memories: [] });
  });

  it('shows an error with Retry instead of "No memories linked yet" when the link read fails', async () => {
    getTribeMemoryLinks.mockRejectedValueOnce(new Error('links down'));
    getMemories.mockRejectedValueOnce(new Error('memories down'));

    renderAt('/tribe?tab=circle');
    fireEvent.click(await screen.findByText('Example Person'));

    expect(await screen.findByText(/Could not load linked memories — links down/)).toBeTruthy();
    expect(screen.getByText(/Could not load recent memories — memories down/)).toBeTruthy();
    expect(screen.queryByText('No memories linked yet.')).toBeNull();

    getTribeMemoryLinks.mockResolvedValueOnce({ links: [] });
    getMemories.mockResolvedValueOnce({ memories: [] });
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    expect(await screen.findByText('No memories linked yet.')).toBeTruthy();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });
});

describe('Tribe person panels and outreach — failed reads', () => {
  beforeEach(() => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    window.localStorage.clear();
  });
  afterEach(() => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [] });
    getTribeOutreach.mockResolvedValue({ threads: [] });
  });

  it('shows an error with Retry instead of "No touchpoints logged yet" when the touchpoint read fails', async () => {
    getTribeTouchpoints.mockRejectedValueOnce(new Error('touchpoints down'));

    renderAt('/tribe?tab=circle');
    fireEvent.click(await screen.findByText('Example Person'));

    expect(await screen.findByText(/Could not load touchpoints — touchpoints down/)).toBeTruthy();
    expect(screen.queryByText('No touchpoints logged yet.')).toBeNull();

    getTribeTouchpoints.mockResolvedValueOnce({ touchpoints: [{ id: 't1', happenedAt: '2026-01-02T00:00:00.000Z', source: 'user', summary: 'Coffee catch-up' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Coffee catch-up')).toBeTruthy();
    expect(screen.queryByText(/Could not load touchpoints/)).toBeNull();
  });

  it('shows an error with Retry instead of hiding the reply queue when the outreach read fails', async () => {
    getTribeOutreach.mockRejectedValueOnce(new Error('outreach down'));

    renderAt('/tribe');

    expect(await screen.findByText(/Could not load threads waiting on a reply — outreach down/)).toBeTruthy();
    expect(screen.queryByText('Waiting on a reply')).toBeNull();

    getTribeOutreach.mockResolvedValueOnce({
      threads: [{
        conversationKey: 'conv-1', personId: 'p1', personName: 'Example Person', source: 'imessage',
        daysAgo: 3, snippet: 'Are we still on for Friday?',
      }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Waiting on a reply')).toBeTruthy();
    expect(screen.queryByText(/Could not load threads/)).toBeNull();
  });
});

describe('Tribe URL-backed selection, delete confirmation, and form labels', () => {
  beforeEach(() => {
    getTribePeople.mockClear();
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    deleteTribePerson.mockClear();
    deleteTribePerson.mockResolvedValue({ success: true });
    window.localStorage.clear();
  });

  it('updates ?person=<id> when clicking a person card and clears it on New relationship', async () => {
    renderAt('/tribe?tab=circle');
    fireEvent.click(await screen.findByText('Example Person'));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?tab=circle&person=p1')
    );

    fireEvent.click(screen.getByRole('button', { name: 'New relationship' }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?tab=circle')
    );
    expect(screen.getByLabelText('Name')).toHaveValue('');
  });

  it('requires inline confirmation before deleting a person and clears ?person= on confirm', async () => {
    renderAt('/tribe?person=p1');
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('tab=circle'));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Example Person'));

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(deleteTribePerson).not.toHaveBeenCalled();
    expect(screen.getByText('Delete?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel delete relationship' }));
    expect(deleteTribePerson).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete relationship' }));
    await waitFor(() => expect(deleteTribePerson).toHaveBeenCalledWith('p1', { silent: true }));
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/tribe?tab=circle')
    );
    expect(screen.queryByText('Example Person')).toBeNull();
    await act(async () => {});
  });

  it('pairs htmlFor with id for all 12 ContactForm fields', async () => {
    renderAt('/tribe?tab=circle');
    await screen.findByLabelText('Name');

    const labels = [
      'Name',
      'Relationship',
      'Ring',
      'Cadence',
      'Last Contact',
      'Energy',
      'Channel',
      'Tags',
      'Emails & handles',
      'Phone numbers',
      'Next Move',
      'Notes',
    ];
    for (const labelText of labels) {
      const control = screen.getByLabelText(labelText);
      expect(control.id).toBeTruthy();
      const labelEl = document.querySelector(`label[for="${control.id}"]`);
      expect(labelEl).not.toBeNull();
    }
  });
});

describe('Tribe failed reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('shows a Retry instead of the empty roster on a failed first read, and recovers on Retry', async () => {
    getTribePeople.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue({ people: PEOPLE });
    renderAt('/tribe');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Tribe');
    expect(screen.queryByText('No relationships yet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Person')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a loaded roster when a tribe:changed refresh fails', async () => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    renderAt('/tribe');
    await screen.findByText('Example Person');

    getTribePeople.mockRejectedValueOnce(new Error('503 down'));
    const handler = socket.on.mock.calls.find(([event]) => event === 'tribe:changed')[1];
    await act(async () => { handler(); });

    expect(screen.getByText('Example Person')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});


describe('Tribe draft protection and roster filters', () => {
  beforeEach(() => {
    getTribePeople.mockResolvedValue({ people: PEOPLE });
    getTribeDuplicateIdentifiers.mockResolvedValue({ emails: [], phones: [] });
    window.localStorage.clear();
  });

  const renderRoutes = (initialEntries) => {
    const router = createMemoryRouter([
      { path: '/tribe', element: <Tribe /> },
      { path: '/away', element: <div>Away</div> },
    ], { initialEntries });
    render(<RouterProvider router={router} />);
    return router;
  };

  const navigate = (router, to) => act(async () => { await router.navigate(to); });

  it.each([
    ['Name', 'Unsaved person'], ['Relationship', 'Friend'], ['Ring', 'core'],
    ['Cadence', '10'], ['Last Contact', '2026-01-01'], ['Energy', 'nourishing'],
    ['Channel', 'Email'], ['Tags', 'test'], ['Emails & handles', 'test@example.com'],
    ['Phone numbers', '+15555550100'], ['Next Move', 'Call'], ['Notes', 'Unsaved note'],
  ])('protects a new draft when only %s changes', async (label, value) => {
    renderAt('/tribe?tab=circle');
    const input = await screen.findByLabelText(label);
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByText('Discard unsaved relationship changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(String(input.value)).toBe(value);
    fireEvent.click(screen.getByText('Example Person'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Example Person');
    await act(async () => {});
  });

  it('protects existing edits when switching contacts and clears the guard after Save', async () => {
    renderAt('/tribe?person=p1');
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Example Person'));
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Edited notes' } });
    fireEvent.click(screen.getByText('Sample Neighbor'));
    expect(screen.getByTestId('location')).toHaveTextContent('person=p1');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Notes')).toHaveValue('Edited notes');
    updateTribePerson.mockResolvedValueOnce({ ...PEOPLE[0], notes: 'Edited notes' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByText('Sample Neighbor'));
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    expect(screen.getByLabelText('Name')).toHaveValue('Sample Neighbor');
    await act(async () => {});
  });

  it('protects route exits and beforeunload; cancel keeps the draft and discard exits', async () => {
    const router = renderRoutes(['/tribe?tab=circle']);
    const notes = await screen.findByLabelText('Notes');
    fireEvent.change(notes, { target: { value: 'Keep these notes' } });
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    await navigate(router, '/away');
    expect(screen.queryByText('Away')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(notes).toHaveValue('Keep these notes');
    await navigate(router, '/away');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Away')).toBeInTheDocument();
    const cleanUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
  });

  it('completes a parked route exit when a new relationship saves successfully', async () => {
    const router = renderRoutes(['/tribe?tab=circle']);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'New person' } });
    let release;
    createTribePerson.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await navigate(router, '/away');
    expect(screen.queryByText('Away')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    await act(async () => { release({ id: 'new-person', name: 'New person' }); });
    expect(await screen.findByText('Away')).toBeInTheDocument();
  });

  it('protects an edited contact when navigating to another person in history', async () => {
    const router = renderRoutes(['/tribe?tab=circle&person=p2', '/tribe?tab=circle&person=p1']);
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Example Person'));
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Keep' } });
    await navigate(router, -1);
    expect(screen.getByLabelText('Name')).toHaveValue('Example Person');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(router.state.location.search).toContain('person=p1');
    expect(screen.getByLabelText('Notes')).toHaveValue('Keep');
    await navigate(router, '/tribe?tab=circle&person=p2');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Sample Neighbor');
    await act(async () => {});
  });

  it('reads roster filters from history and replaces the URL while editing or clearing them', async () => {
    const router = renderRoutes(['/tribe?tab=circle&q=Sample&ring=core', '/tribe?tab=circle&q=Example&ring=tribe']);
    const search = await screen.findByRole('searchbox', { name: 'Search relationships' });
    const ring = screen.getByLabelText('Filter relationships by ring');
    expect(search).toHaveValue('Example');
    expect(ring).toHaveValue('tribe');
    expect(screen.getByText('Example Person')).toBeInTheDocument();
    expect(screen.queryByText('Sample Neighbor')).toBeNull();
    await navigate(router, -1);
    expect(search).toHaveValue('Sample');
    expect(ring).toHaveValue('core');
    expect(screen.getByText('Sample Neighbor')).toBeInTheDocument();
    await navigate(router, 1);
    expect(search).toHaveValue('Example');
    fireEvent.change(search, { target: { value: 'Placeholder' } });
    expect(router.state.location.search).toContain('q=Placeholder');
    expect(screen.getByText('Placeholder Pal')).toBeInTheDocument();
    fireEvent.change(ring, { target: { value: 'core' } });
    expect(router.state.location.search).toContain('ring=core');
    fireEvent.click(screen.getByRole('button', { name: 'Clear Search relationships' }));
    expect(router.state.location.search).toBe('?tab=circle&ring=core');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(router.state.location.search).toBe('?tab=circle');
    await navigate(router, -1);
    expect(search).toHaveValue('Sample');
    expect(ring).toHaveValue('core');
  });
});
