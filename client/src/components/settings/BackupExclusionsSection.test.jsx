import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import BackupExclusionsSection from './BackupExclusionsSection.jsx';

function Exclusions() {
  const [excludePaths, setExcludePaths] = useState([]);
  return (
    <BackupExclusionsSection
      defaultExcludes={[]}
      disabledDefaultExcludes={[]}
      excludePaths={excludePaths}
      disclosure={{ exclusions: true }}
      setExcludePaths={setExcludePaths}
    />
  );
}

it('returns focus to the input after adding by keyboard and announces exclusion changes', async () => {
  const user = userEvent.setup();
  render(<Exclusions />);

  const input = screen.getByRole('textbox', { name: 'Additional Exclude Paths' });
  const add = screen.getByRole('button', { name: 'Add exclude path' });
  const status = screen.getByRole('status');
  await user.type(input, 'cache/');
  await user.tab();
  expect(add).toHaveFocus();
  await user.keyboard('{Enter}');

  expect(input).toHaveFocus();
  expect(input).toHaveValue('');
  expect(add).toBeDisabled();
  expect(status).toHaveTextContent('Added backup exclusion /cache/.');

  await user.tab();
  expect(screen.getByRole('button', { name: 'Remove exclude path /cache/' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(status).toHaveTextContent('Removed backup exclusion /cache/.');
  expect(screen.queryByRole('button', { name: 'Remove exclude path /cache/' })).toBeNull();
});
