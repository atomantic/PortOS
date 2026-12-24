import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { paintMaskShape, useMaskShapes } from '../../hooks/useMaskShapes.js';

// Ignore-zone (preserve-region) mask painter for the Image Cleaner diffusion
// step (issue #1763). The user paints WHITE regions over the source image to
// mark pixels the diffusion pass must NOT alter — comic dialog, faces, fine
// text that img2img garbles. The parent exports the painted mask as a 1-channel
// PNG Blob (white = preserve, black = diffuse) and sends it alongside the raw
// image bytes; the server composites the original pixels back into the white
// regions with a feathered edge.
//
// Two tools: freehand brush and rectangle. Clear wipes the mask; undo pops the
// last committed shape (brush stroke or rectangle) — the mask is a pure
// function of the committed shape list, so both are trivially correct via full
// redraw. Pointer events cover mouse, pen, and touch (touch-action: none so a
// drag doesn't scroll the page).
function IgnoreZonePainter({ imageSrc, tool = 'brush', brushSize = 40, onHasMaskChange, ref }) {
  const canvasRef = useRef(null);
  const imgRef = useRef(null);
  const [dims, setDims] = useState(null);
  const { shapes, inProgress, pointerHandlers, undo, clear, renderMask } = useMaskShapes({
    canvasRef, dims, tool, brushSize,
  });

  const handleImgLoad = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    setDims({ w: img.naturalWidth || img.width || 1, h: img.naturalHeight || img.height || 1 });
  }, []);

  // Report whether any mask exists so the parent can gate the "apply mask" wiring
  // (an empty mask means "preserve nothing" — pointless to send).
  useEffect(() => {
    onHasMaskChange?.(shapes.length > 0);
  }, [shapes.length, onHasMaskChange]);

  // Full redraw from the committed shapes + the in-progress shape. The visible
  // canvas paints WHITE at 40% alpha over the image so the operator can see both
  // the preserved region AND the underlying pixels; the exported mask (below) is
  // opaque white-on-black so the server reads a clean binary mask.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dims) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const all = inProgress ? [...shapes, inProgress] : shapes;
    all.forEach((s) => paintMaskShape(ctx, s, { fill: 'rgba(255,255,255,0.4)', stroke: 'rgba(255,255,255,0.4)' }));
  }, [shapes, inProgress, dims]);

  useImperativeHandle(ref, () => ({
    hasMask: shapes.length > 0,
    clear,
    undo,
    // Export the mask as an opaque 1-bit-ish PNG (white = preserve, black =
    // diffuse) at natural resolution. Returns a Promise<Blob|null>. The server
    // greyscales + resizes it to the cleaned image dims, so exact resolution
    // parity isn't required — but matching the source keeps the edge crisp.
    exportMaskBlob: () => new Promise((resolve) => {
      const out = renderMask();
      if (!out) return resolve(null);
      out.toBlob((blob) => resolve(blob), 'image/png');
    }),
  }), [shapes.length, clear, undo, renderMask]);

  return (
    <div className="relative inline-block max-w-full bg-port-bg rounded-lg overflow-hidden">
      <img
        ref={imgRef}
        src={imageSrc}
        onLoad={handleImgLoad}
        alt="Paint an ignore zone to preserve"
        className="block max-w-full h-auto select-none"
        draggable={false}
      />
      {dims && (
        <canvas
          ref={canvasRef}
          role="img"
          aria-label="Ignore zone mask painting canvas"
          width={dims.w}
          height={dims.h}
          {...pointerHandlers}
          className="absolute inset-0 w-full h-full touch-none cursor-crosshair"
        />
      )}
    </div>
  );
}

export default IgnoreZonePainter;
