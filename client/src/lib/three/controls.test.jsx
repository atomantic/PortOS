import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { MapControls, OrbitControls } from './controls.jsx';

it.each([OrbitControls, MapControls])('attaches default controls, forwards pointer events and restores the previous owner', async Controls => {
  const fixture = await sceneFixture(null);
  const previous = {};
  fixture.state().set({ controls: previous });
  const ref = createRef();
  const onChange = vi.fn();
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const invalidate = vi.fn();
  fixture.state().set({ invalidate });
  await fixture.render(<Controls ref={ref} makeDefault target={[1,2,3]} onChange={onChange} onStart={onStart} onEnd={onEnd} />);
  const controls = ref.current;
  expect(fixture.state().controls).toBe(controls);
  expect(controls.target.toArray()).toEqual([1,2,3]);
  expect(controls.domElement).toBe(fixture.host);
  const update = vi.spyOn(controls, 'update');
  const dispose = vi.spyOn(controls, 'dispose');
  fixture.frame(1);
  expect(update).toHaveBeenCalled();
  for (const type of ['change','start','end']) controls.dispatchEvent({ type });
  expect(invalidate).toHaveBeenCalled();
  for (const listener of [onChange, onStart, onEnd]) expect(listener).toHaveBeenCalled();
  await fixture.render(null);
  expect(dispose).toHaveBeenCalledOnce();
  expect(fixture.state().controls).toBe(previous);
  await fixture.unmount();
});

it('re-applies a prop only when its value changes, so a moved target is not snapped back', async () => {
  const ref = createRef();
  const fixture = await sceneFixture(<OrbitControls ref={ref} target={[0, 0, 0]} minDistance={2} />);
  ref.current.target.set(5, 0, 0);
  await fixture.render(<OrbitControls ref={ref} target={[0, 0, 0]} minDistance={3} />);
  expect(ref.current.target.x).toBe(5);
  expect(ref.current).toMatchObject({ minDistance: 3, enableDamping: true });
  await fixture.render(<OrbitControls ref={ref} target={[1, 0, 0]} minDistance={3} enableDamping={false} />);
  expect(ref.current.target.x).toBe(1);
  expect(ref.current.enableDamping).toBe(false);
  await fixture.unmount();
});
