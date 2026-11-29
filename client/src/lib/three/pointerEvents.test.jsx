import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { withProps } from './assignProps.js';
import { SceneParent } from './sceneContext.jsx';
import { useObjectEvents, useSceneObject } from './sceneObject.js';

// The fixture camera sits at z=10 looking down -z on a 400x200 canvas, so the
// origin is canvas pixel (200, 100) and x=3 lands right of it.
const CENTER = { x: 200, y: 100 };
const RIGHT = { x: 264, y: 100 };
const EMPTY = { x: 20, y: 20 };

let log;
const record = (name, stop = false) => (event) => {
  log.push(`${name}:${event.eventObject?.name ?? 'canvas'}`);
  if (stop) event.stopPropagation();
};

function Box({ name, position, handlers, children }) {
  const mesh = useSceneObject(() => withProps(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()), { name, position }), []);
  useObjectEvents(mesh, handlers);
  return children ? <SceneParent object={mesh}>{children}</SceneParent> : null;
}

function Holder({ name, handlers, children }) {
  const group = useSceneObject(() => withProps(new Group(), { name }), []);
  useObjectEvents(group, handlers);
  return <SceneParent object={group}>{children}</SceneParent>;
}

async function scene(children, options) {
  const fixture = await sceneFixture(children, options);
  fixture.frame(0);
  return fixture;
}

beforeEach(() => {
  log = [];
  HTMLCanvasElement.prototype.setPointerCapture ??= () => {};
  HTMLCanvasElement.prototype.hasPointerCapture ??= () => false;
  HTMLCanvasElement.prototype.releasePointerCapture ??= () => {};
});

describe('delivery order', () => {
  it('delivers nearest first, bubbling to registered ancestors, until a handler stops propagation', async () => {
    const fixture = await scene(<>
      <Holder name="front-group" handlers={{ onClick: record('click') }}>
        <Box name="front" position={[0, 0, 1]} handlers={{ onClick: record('click') }} />
      </Holder>
      <Box name="back" position={[0, 0, -1]} handlers={{ onClick: record('click') }} />
    </>);
    fixture.pointer('pointerdown', CENTER);
    fixture.pointer('click', CENTER);
    expect(log).toEqual(['click:front', 'click:front-group', 'click:back']);
    log = [];
    await fixture.render(<>
      <Box name="front" position={[0, 0, 1]} handlers={{ onClick: record('click', true) }} />
      <Box name="back" position={[0, 0, -1]} handlers={{ onClick: record('click') }} />
    </>);
    fixture.frame(1);
    fixture.pointer('pointerdown', CENTER);
    fixture.pointer('click', CENTER);
    expect(log).toEqual(['click:front']);
    await fixture.unmount();
  });

  it('passes the hit, the native event fields and the ray to handlers', async () => {
    let event;
    const fixture = await scene(<Box name="front" position={[0, 0, 1]} handlers={{ onPointerDown: (e) => { event = e; } }} />);
    fixture.pointer('pointerdown', { ...CENTER, button: 0, pointerType: 'mouse' });
    expect(event.object.name).toBe('front');
    expect(event.eventObject).toBe(event.object);
    expect(event).toMatchObject({ clientX: 200, clientY: 100, button: 0, pointerId: 1 });
    expect(event.distance).toBeCloseTo(8.5);
    expect(event.point.z).toBeCloseTo(1.5);
    expect(event.ray.direction.z).toBeCloseTo(-1);
    expect(event.nativeEvent.type).toBe('pointerdown');
    await fixture.unmount();
  });
});

describe('hover', () => {
  it('reports over and out per object, and a stopped hover keeps the objects behind unhovered', async () => {
    const hover = (stop) => ({ onPointerOver: record('over', stop), onPointerOut: record('out') });
    const fixture = await scene(<>
      <Box name="front" position={[0, 0, 1]} handlers={hover(true)} />
      <Box name="back" position={[0, 0, -1]} handlers={hover()} />
      <Box name="side" position={[3, 0, 0]} handlers={hover()} />
    </>);
    fixture.pointer('pointermove', CENTER);
    fixture.pointer('pointermove', { x: 201, y: 100 });
    fixture.pointer('pointermove', RIGHT);
    fixture.pointer('pointermove', EMPTY);
    expect(log).toEqual(['over:front', 'out:front', 'over:side', 'out:side']);
    log = [];
    fixture.pointer('pointermove', RIGHT);
    fixture.pointer('pointerleave', RIGHT);
    expect(log).toEqual(['over:side', 'out:side']);
    await fixture.unmount();
  });

  it('forgets a hovered object that leaves the scene without reporting it out', async () => {
    const handlers = { onPointerOver: record('over'), onPointerOut: record('out') };
    const fixture = await scene(<Box name="front" position={[0, 0, 1]} handlers={handlers} />);
    fixture.pointer('pointermove', CENTER);
    await fixture.render(null);
    fixture.pointer('pointermove', EMPTY);
    expect(log).toEqual(['over:front']);
    await fixture.unmount();
  });
});

describe('clicks and misses', () => {
  it('clicks only objects the press also hit', async () => {
    const fixture = await scene(<>
      <Box name="front" position={[0, 0, 1]} handlers={{ onClick: record('click') }} />
      <Box name="side" position={[3, 0, 0]} handlers={{ onClick: record('click'), onDoubleClick: record('double') }} />
    </>);
    fixture.pointer('pointerdown', CENTER);
    fixture.pointer('click', RIGHT);
    fixture.pointer('dblclick', RIGHT);
    fixture.pointer('pointerdown', RIGHT);
    fixture.pointer('dblclick', RIGHT);
    expect(log).toEqual(['double:side']);
    await fixture.unmount();
  });

  it('reports a click on nothing to every miss handler, then the canvas, unless the pointer dragged', async () => {
    const onPointerMissed = vi.fn((event) => log.push(`canvas:${event.type}`));
    const fixture = await scene(<>
      <Box name="front" position={[0, 0, 1]} handlers={{ onPointerMissed: (event) => log.push(`missed:front:${event.type}`) }} />
      <Box name="side" position={[3, 0, 0]} handlers={{ onClick: record('click') }} />
    </>);
    fixture.root.onPointerMissed = onPointerMissed;
    fixture.pointer('pointerdown', EMPTY);
    fixture.pointer('click', { x: EMPTY.x + 2, y: EMPTY.y });
    fixture.pointer('pointerdown', EMPTY);
    fixture.pointer('click', { x: EMPTY.x + 3, y: EMPTY.y });
    fixture.pointer('pointerdown', EMPTY);
    fixture.pointer('contextmenu', EMPTY);
    expect(log).toEqual(['missed:front:click', 'canvas:click', 'missed:front:contextmenu', 'canvas:contextmenu']);
    await fixture.unmount();
  });

  it('misses the registered objects a press skipped before the hit handler runs', async () => {
    const fixture = await scene(<>
      <Box name="front" position={[0, 0, 1]} handlers={{ onPointerMissed: () => log.push('missed:front') }} />
      <Box name="side" position={[3, 0, 0]} handlers={{ onPointerDown: record('down'), onClick: record('click') }} />
    </>);
    fixture.pointer('pointerdown', RIGHT);
    fixture.pointer('click', RIGHT);
    expect(log).toEqual(['missed:front', 'down:side', 'missed:front', 'click:side']);
    await fixture.unmount();
  });
});

describe('pointer capture', () => {
  it('keeps delivering a captured pointer to its object after the ray leaves it, until released', async () => {
    let captured;
    const fixture = await scene(<>
      <Box name="handle" position={[0, 0, 1]} handlers={{
        onPointerDown: (event) => { captured = event.target; event.target.setPointerCapture(event.pointerId); },
        onPointerMove: record('move'),
        onPointerUp: (event) => { record('up')(event); event.target.releasePointerCapture(event.pointerId); },
      }} />
      <Box name="side" position={[3, 0, 0]} handlers={{ onPointerMove: record('move', true) }} />
    </>);
    const setCapture = vi.spyOn(fixture.canvas, 'setPointerCapture');
    fixture.pointer('pointerdown', CENTER);
    expect(setCapture).toHaveBeenCalledWith(1);
    expect(captured.hasPointerCapture(1)).toBe(true);
    // The side box stops propagation, but only the capturing object may while the capture lasts.
    fixture.pointer('pointermove', RIGHT);
    fixture.pointer('pointermove', EMPTY);
    fixture.pointer('pointerup', EMPTY);
    expect(captured.hasPointerCapture(1)).toBe(false);
    fixture.pointer('pointermove', EMPTY);
    expect(log).toEqual(['move:side', 'move:handle', 'move:handle', 'up:handle']);
    await fixture.unmount();
  });
});

describe('registration', () => {
  it('uses the latest handlers without re-registering and stops once none remain', async () => {
    const fixture = await scene(<Box name="front" position={[0, 0, 1]} handlers={{ onClick: record('first') }} />);
    await fixture.render(<Box name="front" position={[0, 0, 1]} handlers={{ onClick: record('second') }} />);
    fixture.pointer('pointerdown', CENTER);
    fixture.pointer('click', CENTER);
    await fixture.render(<Box name="front" position={[0, 0, 1]} handlers={{}} />);
    fixture.root.onPointerMissed = () => log.push('canvas');
    fixture.pointer('pointerdown', CENTER);
    fixture.pointer('click', CENTER);
    expect(log).toEqual(['second:front', 'canvas']);
    await fixture.unmount();
  });
});
