/**
 * The beats in Blender (portos_film/actions.py, #25622): its plan matches the
 * one PortOS checked (planBeats), and every frame's state is a pure function
 * of time. Standard library only, so this runs without Blender.
 */
import { expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { resolveTestPython, PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS } from '../../lib/testHelper.js';
import { planBeats } from '../../lib/worldBuilder/sceneBeats.js';
import { beatScene } from '../../lib/worldBuilder/__fixtures__/beatScene.js';

const PY = fileURLToPath(new URL('./py/', import.meta.url));

const SCRIPT = `
import json, sys, random
sys.path.insert(0, sys.argv[1])
from portos_film import actions
data = json.loads(sys.argv[2])
timeline = actions.plan(data)
times = [i / 4.0 for i in range(0, 80)]
forward = [json.dumps(actions.state_at(data, timeline, t), sort_keys=True) for t in times]
order = list(range(len(times))); random.Random(7).shuffle(order)
pure = all(json.dumps(actions.state_at(data, timeline, times[i]), sort_keys=True) == forward[i] for i in order)
at = {str(t): actions.state_at(data, timeline, t) for t in json.loads(sys.argv[3])}
print(json.dumps({"timeline": timeline, "pure": pure, "at": at}))
`;

it('plays the beats PortOS checked, the same way at any frame', async () => {
  const data = beatScene();
  const times = [1.25, 3.9, 6, 9, 17.9];
  const { stdout } = await promisify(execFile)(resolveTestPython(), ['-I', '-c', SCRIPT, PY, JSON.stringify(data), JSON.stringify(times)], { timeout: PY_SUBPROCESS_TIMEOUT_MS });
  const { timeline, pure, at } = JSON.parse(stdout);
  const checked = planBeats(data);
  expect(timeline.beats.map((b) => [b.kind, b.start, b.end])).toEqual(checked.beats.map((b) => [b.kind, b.start, b.end]));
  expect(timeline.end).toBe(checked.end);
  expect(pure).toBe(true);

  const firstWalk = checked.beats[0];
  const p = 1.25 / firstWalk.end;
  // Walking toward the book, a quarter into a stride, facing the way it goes.
  expect(at['1.25'].actors.reader.layers).toEqual([['walk', 0.25]]);
  expect(at['1.25'].actors.reader.position.map((n) => n.toFixed(6))).toEqual([-2 + 3 * p, -1 + 1.4 * p].map((n) => n.toFixed(6)));
  expect(at['1.25'].actors.reader.heading.toFixed(3)).toBe(((Math.atan2(3, -1.4) * 180) / Math.PI).toFixed(3));
  expect(at['1.25'].props.book.heldBy).toBeNull();
  // Past the turn of the reach the book is in hand, and the arm is coming back.
  expect(at['3.9'].props.book.heldBy).toBe('reader');
  expect(at['3.9'].actors.reader.layers.map(([id, v]) => [id, v.toFixed(3)])).toEqual([['reach', '0.500']]);
  // Sitting down at the chair, still carrying it; then seated and reading with the book open.
  expect(at['6'].actors.reader.layers.map(([id, v]) => [id, v.toFixed(3)])).toEqual([['sit', '0.333'], ['carry', '0.000']]);
  expect(at['6'].actors.reader.heading).toBe(90);
  expect(at['9'].actors.reader.layers).toEqual([['sit', 1], ['carry', 0]]);
  expect(at['9'].props.book.actions).toEqual({ open: 1 });
  // Put on the shelf, closed, standing where the shelf anchor says.
  expect(at['17.9'].props.book).toEqual({ heldBy: null, position: [-2, 2, 1], heading: 0, actions: { open: 0 } });
  expect(at['17.9'].actors.reader.position).toEqual([-2, 2]);
}, PY_TEST_TIMEOUT_MS);
