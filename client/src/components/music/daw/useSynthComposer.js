/**
 * useSynthComposer — the Composer choices of a Synth lane's AI editor, and the check that holds a proposal to them.
 *
 * The lane source and each limited proposal compile in the sandbox frame, and `checkRevision` compares the two
 * compiled scores: the prompt alone does not protect a kept track. The host renders `<iframe {...frameProps} />`.
 */

import { useEffect, useState } from 'react';
import { barIndex } from '../studio/scoreLanes';
import { checkRevision, composerGuidance } from '../studio/composer';
import useDawSynthCompiler from './useDawSynthCompiler.js';

const NO_DIRECTION = { pass: '', values: {}, locked: [], target: '', scopeLoop: false };

// A Synth lane plays from bar 1, so the timeline loop's seconds are the song's own.
function loopBars(score, loopRange) {
  if (!score || !loopRange || loopRange.startSec >= score.seconds) return null;
  // The loop's edges are computed bar lines, so look just inside them.
  const at = (seconds) => barIndex(score.barTimes, score.barSeconds, seconds);
  return [at(loopRange.startSec + 0.001), Math.min(score.bars, at(loopRange.endSec - 0.001) + 1)];
}

export default function useSynthComposer({ source, loopRange }) {
  const { frameProps, compile } = useDawSynthCompiler();
  const [direction, setDirection] = useState(NO_DIRECTION);
  const [compiled, setCompiled] = useState(null); // { source, score } or { source, error }
  const hasCode = !!source.trim();

  useEffect(() => {
    if (!source.trim()) return undefined;
    let current = true;
    compile(source).then(
      ({ engineScore }) => { if (current) setCompiled({ source, score: engineScore }); },
      (err) => { if (current) setCompiled({ source, error: err.message }); },
    );
    return () => { current = false; };
  }, [source, compile]);

  const ready = compiled?.source === source && !!compiled.score;
  const score = hasCode ? compiled?.score : undefined;
  const names = score?.tracks.map((track) => track.name) ?? [];
  // A choice naming a track the lane no longer has is dropped. Until the current code compiles, all are held.
  const exists = (name) => hasCode && (!ready || names.includes(name));
  const options = { ...direction, target: exists(direction.target) ? direction.target : '', locked: direction.locked.filter(exists) };
  const loop = loopBars(score, loopRange);
  const scope = { ...options, range: options.scopeLoop ? loop : null };
  const loopHeld = options.scopeLoop && hasCode && !!loopRange && (!ready || !!loop);
  const constrained = !!(scope.target || scope.locked.length || loopHeld);

  /** Why `candidate` breaks the choices in force when this was called, or '' when it keeps them. */
  const check = (candidate) => compile(candidate).then(
    ({ engineScore }) => checkRevision(compiled.score, engineScore, scope),
    (err) => `The proposal does not compile, so the kept tracks cannot be checked: ${err.message}`,
  );

  return {
    frameProps,
    options,
    setOptions: setDirection,
    names,
    score,
    loop,
    constrained,
    canRevise: !constrained || ready,
    compileError: compiled?.source === source ? compiled.error : undefined,
    guidance: composerGuidance(scope),
    check,
  };
}
