/**
 * Deck print step: the shared print setup, checklist and sheet preview over the deck, with a print-ready PDF download.
 *
 * Faces print N-up at a standard card trim (poker for playing decks, tarot
 * for tarot, or another the designer picks) with the deck's back on the
 * duplex side. The checklist names unapproved cards and a missing back, so
 * the final review happens before the file is made.
 */

import { useMemo, useState } from 'react';
import PrintSetupPanel from '../print/PrintSetupPanel.jsx';
import { PRINT_CARD_TRIMS, PRINT_DEFAULTS } from '../../lib/printLayout.js';
import { DECK_BACK_KEY, cardActiveImageRef, cardApproved, deckPrintDescription, deckPrintTrim } from '../../lib/decks';
import { downloadDeckPrintPdf } from '../../services/apiDecks.js';

const trimIdFor = (deck) => {
  const trim = deckPrintTrim(deck);
  return Object.keys(PRINT_CARD_TRIMS).find((id) => PRINT_CARD_TRIMS[id] === trim) || 'poker';
};

export default function DeckPrintPanel({ deck }) {
  const [settings, setSettings] = useState(() => ({ ...PRINT_DEFAULTS, approvedOnly: false, trim: trimIdFor(deck) }));
  const description = useMemo(
    () => deckPrintDescription(deck, { trim: settings.trim, approvedOnly: settings.approvedOnly }),
    [deck, settings.trim, settings.approvedOnly],
  );
  const faces = deck.cards.filter((c) => c.key !== DECK_BACK_KEY);
  const unapproved = faces.filter((c) => !cardApproved(c)).length;
  const back = deck.cards.find((c) => c.key === DECK_BACK_KEY);
  const checks = [
    {
      ok: unapproved === 0,
      text: unapproved
        ? `${unapproved} of ${faces.length} cards are not approved yet${settings.approvedOnly ? ' and are left out' : ''} — approve each in its card drawer.`
        : 'Every card is approved.',
    },
    { ok: Boolean(back && cardActiveImageRef(back)), text: back && cardActiveImageRef(back) ? 'The deck has a rendered back.' : 'The card back is not rendered yet, so backs print blank.' },
  ];

  return (
    <PrintSetupPanel
      idPrefix="deck-print"
      description={description}
      settings={settings}
      onChange={setSettings}
      checks={checks}
      showTrim
      download={(query) => downloadDeckPrintPdf(deck.id, query)}
    />
  );
}
