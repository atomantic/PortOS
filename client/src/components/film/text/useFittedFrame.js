// Sizes an overlay to the film frame inside its parent, the way the contained picture beneath it is fitted.
import { useLayoutEffect } from 'react';

export default function useFittedFrame(ref, ratio) {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const fit = () => {
      const bounds = node.parentElement.getBoundingClientRect();
      const height = Math.min(bounds.height, bounds.width / ratio);
      node.style.width = `${height * ratio}px`;
      node.style.height = `${height}px`;
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    observer?.observe(node.parentElement);
    fit();
    return () => observer?.disconnect();
  }, [ref, ratio]);
}
