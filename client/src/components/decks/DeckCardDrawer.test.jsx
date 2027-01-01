import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from '../../lib/router/index.js';
import DeckCardDrawer from './DeckCardDrawer';

const deck = {
  id: 'd1',
  kind: 'tarot',
  cardSize: { width: 888, height: 1536 },
  layoutPrompt: 'Full tarot card, framed border',
  influences: { embrace: ['copperplate engraving'], avoid: ['blurry'] },
};
const card = {
  id: 'c1', key: 'major-0', name: 'The Fool', groupLabel: 'Major Arcana',
  prompt: 'a youth at a cliff edge', negativePrompt: 'text', imageRefs: [],
  primaryImageRef: null, render: null, canonRef: null,
};

const renderInRouter = (ui) => render(ui, { wrapper: MemoryRouter });
const renderDrawer = (over = {}) => renderInRouter(
  <DeckCardDrawer
    deck={deck}
    card={card}
    open
    inFlight={null}
    onClose={vi.fn()}
    onSave={vi.fn()}
    onRender={vi.fn()}
    onPreview={vi.fn()}
    {...over}
  />,
);

describe('DeckCardDrawer render prompt', () => {
  it('attributes each clause, so deck-wide wording is not mistaken for the card', () => {
    renderDrawer();
    expect(screen.getByText('copperplate engraving')).toBeInTheDocument();
    expect(screen.getByText('Full tarot card, framed border')).toBeInTheDocument();
    expect(screen.getAllByText(/One-way card face: all rank, suit and title markings/).length).toBeGreaterThan(0);
    expect(screen.getByText('The Fool: a youth at a cliff edge')).toBeInTheDocument();
    expect(screen.getByText('text, upside-down index, rotated bottom-right rank, inverted duplicate, mirrored lettering, blurry')).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`copperplate engraving\\. Full tarot card, framed border\\. One-way card face:.*The Fool: a youth at a cliff edge`))).toBeInTheDocument();
  });

  it('still names a clause the deck has not filled in', () => {
    renderDrawer({ deck: { id: 'd1', kind: 'tarot' } });
    // "Deck style: —" is the answer to "why doesn't my card match the deck?";
    // dropping the empty row hides the answer.
    expect(screen.getByText('Deck style')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('renders each version with v{N}, active indicator, and unrounded thumbnail', () => {
    const onSave = vi.fn();
    renderDrawer({
      card: {
        ...card,
        imageRefs: ['fool-v1.png', 'fool-v2.png'],
        primaryImageRef: 'fool-v2.png',
      },
      onSave,
    });

    expect(screen.getByText('v1')).toBeInTheDocument();
    expect(screen.getByText('v2')).toBeInTheDocument();

    // v2 is active
    expect(screen.getByRole('button', { name: 'v2 is active' })).toBeDisabled();

    // v1 is not active, can be set as active
    const setActiveBtn = screen.getByRole('button', { name: 'Set v1 as active' });
    expect(setActiveBtn).toBeEnabled();
    setActiveBtn.click();
    expect(onSave).toHaveBeenCalledWith({ primaryImageRef: 'fool-v1.png' });

    // Thumbnails should not have rounded corners cutting off card art, and
    // must use the deck's own trim (not a 2:3 cover box) so the banner stays
    // in frame.
    const imgs = screen.getAllByRole('img');
    expect(imgs.length).toBe(2);
    imgs.forEach((img) => {
      expect(img.className).not.toMatch(/\brounded\b/);
      expect(img.className).toMatch(/\bobject-contain\b/);
      expect(img.className).not.toMatch(/\bobject-cover\b/);
      expect(img.className).not.toMatch(/aspect-\[2\/3\]/);
      expect(img.style.aspectRatio).toBe('888 / 1536');
    });
  });
});

describe('DeckCardDrawer review', () => {
  it('approves the active render, and reads a newer active render as unreviewed', () => {
    const onSave = vi.fn();
    const { rerender } = renderDrawer({ card: { ...card, imageRefs: ['fool-v1.png'] }, onSave });
    screen.getByRole('button', { name: /approve v1/i }).click();
    expect(onSave).toHaveBeenCalledWith({ approved: true, approvalImageRef: 'fool-v1.png' });

    rerender(
      <DeckCardDrawer deck={deck} card={{ ...card, imageRefs: ['fool-v1.png'], approvedImageRef: 'fool-v1.png' }} open inFlight={null} onClose={vi.fn()} onSave={onSave} onRender={vi.fn()} onPreview={vi.fn()} />,
    );
    expect(screen.getByText('Approved')).toBeInTheDocument();
    screen.getByRole('button', { name: /withdraw approval/i }).click();
    expect(onSave).toHaveBeenLastCalledWith({ approved: false });

    rerender(
      <DeckCardDrawer deck={deck} card={{ ...card, imageRefs: ['fool-v1.png', 'fool-v2.png'], approvedImageRef: 'fool-v1.png' }} open inFlight={null} onClose={vi.fn()} onSave={onSave} onRender={vi.fn()} onPreview={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /approve v2/i })).toBeInTheDocument();
    expect(screen.getByText(/a newer render is active since you approved/i)).toBeInTheDocument();
  });

  it('offers no approval before anything is rendered', () => {
    renderDrawer();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });
});


describe('DeckCardDrawer unsaved text', () => {
  const other = { ...card, id: 'c2', name: 'The Magician', prompt: 'a table of tools' };
  const QUESTION = 'Discard your unsaved changes to this card?';

  // The open card comes from `?card=`, as it does on the deck page.
  function Harness({ onSave }) {
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const location = useLocation();
    const [cards, setCards] = useState([card, other]);
    const [saving, setSaving] = useState(false);
    const selected = cards.find((c) => c.id === params.get('card')) || null;
    const save = async (patch) => {
      setSaving(true);
      const next = await onSave(patch);
      setSaving(false);
      setCards((prev) => prev.map((c) => (c.id === next.id ? next : c)));
    };
    return (
      <>
        <Link to="/elsewhere">Sidebar link</Link>
        <button type="button" onClick={() => navigate(-1)}>Back</button>
        <button type="button" onClick={() => setParams({ card: 'c2' })}>Other card</button>
        <output data-testid="search">{location.search}</output>
        <DeckCardDrawer deck={deck} card={selected} open={!!selected} inFlight={null} saving={saving}
          onClose={() => setParams({})} onSave={save} onRender={vi.fn()} onPreview={vi.fn()} />
      </>
    );
  }

  const open = (onSave = vi.fn()) => render(
    <MemoryRouter initialEntries={['/deck', '/deck?card=c1']} initialIndex={1}>
      <Routes>
        <Route path="/deck" element={<Harness onSave={onSave} />} />
        <Route path="/elsewhere" element={<p>Another page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const prompt = () => screen.getByLabelText('Subject prompt');
  const type = (value) => fireEvent.change(prompt(), { target: { value } });
  // The drawer makes the rest of the page inert, hence `hidden`.
  const click = (name, role = 'button') => act(async () => { fireEvent.click(screen.getByRole(role, { name, hidden: true })); });
  const pressEscape = () => act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  const clickOutside = () => act(async () => { fireEvent.click(document.querySelector('[aria-hidden="true"].absolute.inset-0')); });

  it.each([['Escape', pressEscape], ['a click outside', clickOutside]])('ignores %s while dirty', async (_name, dismiss) => {
    open();
    type('an unsaved idea');
    await dismiss();
    expect(prompt()).toHaveValue('an unsaved idea');
    expect(screen.queryByText(QUESTION)).toBeNull();
  });

  it.each([['Escape', pressEscape], ['a click outside', clickOutside]])('closes a clean drawer on %s', async (_name, dismiss) => {
    open();
    await dismiss();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([['Close card', 'button'], ['Back', 'button'], ['Sidebar link', 'link'], ['Other card', 'button']])(
    'asks once on %s, keeps the text, and leaves on Discard',
    async (name, role) => {
      open();
      type('an unsaved idea');
      await click(name, role);
      expect(screen.getAllByText(QUESTION)).toHaveLength(1);
      await click('Keep editing');
      expect(screen.queryByText(QUESTION)).toBeNull();
      expect(prompt()).toHaveValue('an unsaved idea');

      await click(name, role);
      await click('Discard');
      expect(screen.queryByText(QUESTION)).toBeNull();
      if (name === 'Sidebar link') expect(screen.getByText('Another page')).toBeInTheDocument();
      else if (name === 'Other card') expect(prompt()).toHaveValue('a table of tools');
      else expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('keeps typed text when a background refresh changes the open card, and refreshes the untouched field', () => {
    const ui = (next) => (
      <DeckCardDrawer deck={deck} card={next} open inFlight={null}
        onClose={vi.fn()} onSave={vi.fn()} onRender={vi.fn()} onPreview={vi.fn()} />
    );
    const { rerender } = renderInRouter(ui(card));
    type('an unsaved idea');
    rerender(ui({ ...card, prompt: 'a generated prompt', negativePrompt: 'generated negative' }));
    expect(prompt()).toHaveValue('an unsaved idea');
    expect(screen.getByLabelText(/Extra negative/)).toHaveValue('generated negative');
    rerender(ui(other));
    expect(prompt()).toHaveValue(other.prompt);
  });

  it('never asks about a save, even when the server trims the text and Close is clicked mid-save', async () => {
    let finish;
    open(vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    // Trailing space: the server stores the trimmed text.
    type('a youth at a cliff edge, dawn ');
    await click('Save prompt');
    await click('Close card');
    expect(screen.queryByText(QUESTION)).toBeNull();
    await act(async () => { finish({ ...card, prompt: 'a youth at a cliff edge, dawn' }); });
    expect(screen.queryByText(QUESTION)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('search').textContent).toBe('');
  });
});
