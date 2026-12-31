/**
 * An agent-designed title drawn over a shot's picture, in a sandboxed frame with no network and no access to this page.
 * `window` is where the title shows on the film clock; `time` is null while `clock` plays.
 */
import { useEffect, useRef, useState } from 'react';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';
import { loadTitleFaces, TITLE_FRAME_SOURCE, titleFrameDoc } from './titleFrameDoc.js';
import useFittedFrame from './useFittedFrame.js';

const HEIGHT = 1080;

export default function TitleDesignFrame({ code, placement, title, subtitle = '', window: shown, clock, time, aspect }) {
  const node = useRef(null);
  // The frame that answered, so a new design's frame gets the fonts and the time again.
  const [ready, setReady] = useState(null);
  const [problem, setProblem] = useState(null);
  const ratio = frameRatio(aspect);
  const width = Math.round(HEIGHT * ratio);
  const { startSec, endSec } = shown;
  useFittedFrame(node, ratio);

  useEffect(() => {
    let current = true;
    setProblem(null);
    const receive = ({ source, data }) => {
      if (!node.current || source !== node.current.contentWindow || data?.source !== TITLE_FRAME_SOURCE) return;
      if (data.type === 'error') setProblem(String(data.message));
      if (data.type !== 'ready') return;
      loadTitleFaces().then((faces) => {
        if (!current) return;
        node.current?.contentWindow?.postMessage({ source: TITLE_FRAME_SOURCE, type: 'fonts', faces }, '*');
        setReady(code);
      });
    };
    globalThis.addEventListener('message', receive);
    return () => {
      current = false;
      globalThis.removeEventListener('message', receive);
    };
  }, [code]);

  useEffect(() => {
    if (ready !== code) return undefined;
    let animation = 0;
    const draw = (at) => node.current?.contentWindow?.postMessage({
      source: TITLE_FRAME_SOURCE, type: 'draw',
      frame: at >= startSec && at < endSec ? { title, subtitle, placement, t: at - startSec, durationSec: endSec - startSec, width, height: HEIGHT } : null,
    }, '*');
    const tick = () => {
      draw(clock.read().t);
      animation = requestAnimationFrame(tick);
    };
    if (clock.playing) tick();
    else draw(time);
    return () => cancelAnimationFrame(animation);
  }, [ready, code, placement, title, subtitle, startSec, endSec, clock, time, width]);

  return (
    <>
      <iframe key={code} ref={node} srcDoc={titleFrameDoc(code)} sandbox="allow-scripts" referrerPolicy="no-referrer" title={`Designed title: ${title}`} tabIndex={-1}
        style={{ colorScheme: 'light' }} className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 border-0 bg-transparent" />
      {problem && <p role="alert" className="absolute inset-x-2 bottom-2 z-20 rounded bg-port-bg/90 px-2 py-1 text-xs text-port-error">This title design can't be drawn: {problem}</p>}
    </>
  );
}
