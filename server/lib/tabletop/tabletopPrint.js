/**
 * Board and card game print description: groups components by kind and trim into print sections with copies, rules text and group backs, plus the rulebook pages.
 *
 * Pure, so the server's PDF (`services/tabletop/print.js`) and the client's
 * print preview build the same sheets from one definition. A card's back is
 * its group's back component (`tabletopCardBackFor`); backs never print as
 * fronts. Each item carries the pixel size its art renders at, so the print
 * checklist can flag art too small for its printed size.
 */

import {
  isTabletopCardBack, TABLETOP_COMPONENT_KIND, TABLETOP_COMPONENT_KINDS, TABLETOP_ITEM_STATUS, tabletopCardBackFor,
  tabletopComponentSizeMm, tabletopKindPluralLabel, tabletopRenderSize,
} from './tabletopTemplates.js';

export function tabletopPrintDescription(game, { approvedOnly = false, rulebook = true } = {}) {
  const components = Array.isArray(game?.components) ? game.components : [];
  const included = components.filter((c) => !approvedOnly || c.status === TABLETOP_ITEM_STATUS.APPROVED);
  const sections = [];
  for (const kind of TABLETOP_COMPONENT_KINDS) {
    const bySize = new Map();
    for (const component of included) {
      if (component.kind !== kind || isTabletopCardBack(component)) continue;
      const { widthMm, heightMm } = tabletopComponentSizeMm(component);
      const key = `${widthMm}x${heightMm}`;
      if (!bySize.has(key)) bySize.set(key, { widthMm, heightMm, items: [] });
      // Backs come from the full roster: an unapproved back still backs approved cards.
      const back = kind === TABLETOP_COMPONENT_KIND.CARD ? tabletopCardBackFor(component, components) : null;
      const { width, height } = tabletopRenderSize(component);
      bySize.get(key).items.push({
        id: component.id,
        name: component.name,
        text: component.text,
        imageRef: component.primaryImageRef,
        backImageRef: back?.primaryImageRef || null,
        copies: component.quantity,
        pixelWidth: width,
        pixelHeight: height,
      });
    }
    for (const { widthMm, heightMm, items } of bySize.values()) {
      sections.push({ label: `${tabletopKindPluralLabel(kind, game.format)} (${widthMm} × ${heightMm} mm)`, kind, widthMm, heightMm, items });
    }
  }
  const sectionsToPrint = rulebook ? (game?.rulebook || []).filter((s) => !approvedOnly || s.status === TABLETOP_ITEM_STATUS.APPROVED) : [];
  return {
    title: game?.name || '',
    sections,
    rulebook: sectionsToPrint.length
      ? [...(game.pitch ? [{ title: 'About this game', body: game.pitch }] : []), ...sectionsToPrint.map((s) => ({ title: s.title, body: s.body }))]
      : [],
  };
}
