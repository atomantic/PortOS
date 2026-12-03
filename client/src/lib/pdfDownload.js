/** Surface PDF text substitutions after a successful export download. */

import toast from '../components/ui/Toast';
import { formatCount } from '../utils/formatters';

export function warnPdfTextSubstitutions(report) {
  if (!(report?.total > 0)) return;
  const examples = report.characters.slice(0, 3).map(({ character }) => {
    if (/[\p{C}\p{M}\p{Z}]/u.test(character)) {
      return `U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    }
    return character;
  });
  const label = report.total === 1 ? 'character' : 'characters';
  const suffix = examples.length ? ` (for example ${examples.join(', ')})` : '';
  toast.warning(`${formatCount(report.total)} ${label} could not be printed exactly in the PDF${suffix}`);
}
