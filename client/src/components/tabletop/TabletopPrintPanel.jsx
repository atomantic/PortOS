/**
 * Board and card game print step: the shared print setup, checklist and sheet preview over the game's print description, with a print-ready PDF download.
 *
 * Cards print N-up with their group's back on the duplex side, boards and
 * play mats tile across sheets or print oversize for a print shop, and the
 * rulebook follows. Unapproved components and rulebook sections are listed
 * so the final review happens before the file is made.
 */

import { useMemo, useState } from 'react';
import PrintSetupPanel from '../print/PrintSetupPanel.jsx';
import { PRINT_DEFAULTS } from '../../lib/printLayout.js';
import { plural } from '../../lib/formatters.js';
import { isTabletopCardBack, TABLETOP_ITEM_STATUS, tabletopPrintDescription } from '../../lib/tabletop.js';
import { downloadTabletopPrintPdf } from '../../services/apiTabletop.js';

export default function TabletopPrintPanel({ game }) {
  const [settings, setSettings] = useState({ ...PRINT_DEFAULTS, approvedOnly: false, rulebook: true });
  const description = useMemo(
    () => tabletopPrintDescription(game, { approvedOnly: settings.approvedOnly, rulebook: settings.rulebook }),
    [game, settings.approvedOnly, settings.rulebook],
  );
  const pieces = game.components.filter((c) => !isTabletopCardBack(c));
  const unapproved = pieces.filter((c) => c.status !== TABLETOP_ITEM_STATUS.APPROVED).length;
  // A draft back still prints behind approved cards (`tabletopPrintDescription`), so it is named on its own.
  const backsUnapproved = settings.backs
    ? game.components.filter((c) => isTabletopCardBack(c) && c.primaryImageRef && c.status !== TABLETOP_ITEM_STATUS.APPROVED).length
    : 0;
  const sectionsUnapproved = game.rulebook.filter((s) => s.status !== TABLETOP_ITEM_STATUS.APPROVED).length;
  const checks = [
    ...(backsUnapproved ? [{
      ok: false,
      text: `${plural(backsUnapproved, 'card back')} still in draft but printed anyway — approve in Components.`,
    }] : []),
    {
      ok: unapproved === 0,
      text: unapproved
        ? `${unapproved} of ${plural(pieces.length, 'component')} still in draft${settings.approvedOnly ? ' and left out' : ''} — approve in Components.`
        : `Every ${backsUnapproved ? 'other ' : ''}component is approved.`,
    },
    ...(settings.rulebook && game.rulebook.length ? [{
      ok: sectionsUnapproved === 0,
      text: sectionsUnapproved ? `${sectionsUnapproved} rulebook section${sectionsUnapproved === 1 ? ' is a draft' : 's are drafts'}.` : 'The rulebook is approved.',
    }] : []),
  ];

  return (
    <div className="mx-auto max-w-5xl">
      <PrintSetupPanel
        idPrefix="tabletop-print"
        description={description}
        settings={settings}
        onChange={setSettings}
        checks={checks}
        showRulebook
        download={(query) => downloadTabletopPrintPdf(game.id, query)}
      />
    </div>
  );
}
