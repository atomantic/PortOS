import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import DawMixerDrawer from './DawMixerDrawer';

afterEach(cleanup);

const session = {
  id: 'daw-demo',
  master: { gainDb: -6, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  groups: [{ id: 'bus-1', name: 'Drums', gainDb: 4, pan: 0.5, muted: false, solo: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } }],
  returns: [],
  lanes: [],
};

function mount() {
  let current;
  function Harness() {
    const [value, setValue] = useState(session);
    current = value;
    return <DawMixerDrawer session={value} onEdit={(update) => setValue((prev) => (typeof update === 'function' ? update(prev) : update))} />;
  }
  render(<Harness />);
  return () => current;
}

describe('DawMixerDrawer slider reset by double-click', () => {
  it('resets the master level to 0 dB', () => {
    const read = mount();
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'Master level' }));
    expect(read().master.gainDb).toBe(0);
  });

  it('resets a bus level to 0 dB and its pan to centre', () => {
    const read = mount();
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'Drums level' }));
    expect(read().groups[0].gainDb).toBe(0);
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'Drums pan' }));
    expect(read().groups[0].pan).toBe(0);
  });
});
