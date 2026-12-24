import { fireEvent, screen, within } from '@testing-library/react';

/**
 * Reach the tabs of a `GroupedRouteTabsHeader` the way a user does: the active group shows its
 * tabs in the row, and every other group shows them in a menu behind a button.
 */
const groupsOf = (nav) => [...nav.querySelectorAll('[role="group"], button[aria-haspopup="menu"]')];

const openMenu = (trigger) => {
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return screen.getByRole('menu', { name: trigger.textContent });
};

/** Every group in row order as `[group name, [tab labels]]`, with each menu opened and closed again. */
export function readGroupedTabs(nav) {
  return groupsOf(nav).map((group) => {
    if (group.getAttribute('role') === 'group') {
      const name = document.getElementById(group.getAttribute('aria-labelledby')).textContent;
      return [name, within(group).getAllByRole('link').map((link) => link.textContent)];
    }
    const labels = within(openMenu(group)).getAllByRole('menuitem').map((item) => item.textContent);
    fireEvent.click(group);
    return [group.textContent, labels];
  });
}

/** The link to a tab, after opening the menu of its group when the tab is not in the row. */
export function openGroupedTab(nav, label) {
  const inRow = within(nav).queryByRole('link', { name: label });
  if (inRow) return inRow;
  for (const trigger of nav.querySelectorAll('button[aria-haspopup="menu"]')) {
    const item = within(openMenu(trigger)).queryByRole('menuitem', { name: label });
    if (item) return item;
  }
  throw new Error(`No group of "${nav.getAttribute('aria-label')}" has a tab named "${label}"`);
}
