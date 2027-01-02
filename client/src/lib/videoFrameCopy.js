/**
 * Copy the frame a `<video>` shows, with the colors the browser shows it in, for an effect that covers the video with a canvas.
 *
 * Chrome on macOS shows a hardware-decoded clip lighter than `drawImage`, an ImageBitmap, a VideoFrame or a WebGL
 * texture copies it: a gray of 64 is 73 on screen. A WebGPU external texture goes through the conversion of the screen,
 * and had the values of the `<video>` within 1 of 255 (#28726). Everywhere else the callers keep `drawImage`:
 * - WebKit has it the other way round. There `drawImage` is the copy that matches, and the WebGPU one is darker.
 * - Chrome has WebGPU on https and localhost only.
 * - An HDR clip matches with `drawImage`, and is far too light as an external texture.
 */

const HDR_TRANSFERS = ['pq', 'hlg'];

const SHADER = `
  struct Corner { @builtin(position) at: vec4f, @location(0) uv: vec2f };
  @group(0) @binding(0) var frame: texture_external;
  @group(0) @binding(1) var smooth_sampler: sampler;
  @vertex fn cover(@builtin(vertex_index) index: u32) -> Corner {
    let uv = vec2f(f32(index & 1), f32(index >> 1)) * 2;
    return Corner(vec4f(uv.x * 2 - 1, 1 - uv.y * 2, 0, 1), uv);
  }
  @fragment fn copy(corner: Corner) -> @location(0) vec4f {
    return textureSampleBaseClampToEdge(frame, smooth_sampler, corner.uv);
  }`;

// undefined until something asks for a copy, null while there is none to be had, else what a copy needs.
let copier;

const isChromium = () => navigator.userAgentData?.brands?.some(({ brand }) => brand === 'Chromium') === true;

async function createCopier() {
  const device = await (await navigator.gpu.requestAdapter())?.requestDevice();
  if (!device) return null;
  const format = navigator.gpu.getPreferredCanvasFormat();
  const module = device.createShaderModule({ code: SHADER });
  const pipeline = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] } });
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext('webgpu');
  context.configure({ device, format, alphaMode: 'premultiplied' });
  return { device, pipeline, canvas, context, sampler: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) };
}

/** Get ready to copy, which takes a moment the first time. An overlay calls it ahead of its first effect. */
export function prepareVideoFrameCopies() {
  if (copier !== undefined) return;
  copier = null;
  if (!navigator.gpu || !isChromium()) return;
  createCopier().then((ready) => {
    copier = ready;
    // The browser takes the device away when its GPU process restarts. The next copy asks for another.
    ready?.device.lost.then(() => { copier = undefined; });
  }, () => {});
}

/** Whether `copyVideoFrame` copies with WebGPU now, so that a picture painted before that is painted again. */
export const copiesVideoFrames = () => Boolean(copier);

/**
 * `video`'s current frame at its own size, on a canvas that the next copy reuses. Null where `drawImage` is the copy to
 * use, and while there is no frame.
 */
export function copyVideoFrame(video) {
  prepareVideoFrameCopies();
  if (!copier) return null;
  const { device, pipeline, canvas, context, sampler } = copier;
  const { videoWidth: width, videoHeight: height } = video;
  if (!width || !height || Math.max(width, height) > device.limits.maxTextureDimension2D) return null;
  let frame = null;
  try {
    frame = new VideoFrame(video);
    if (HDR_TRANSFERS.includes(frame.colorSpace.transfer)) return null;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: device.importExternalTexture({ source: frame }) }, { binding: 1, resource: sampler }],
    }));
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return canvas;
  } catch {
    // A clip without a decoded frame has none to copy.
    return null;
  } finally { frame?.close(); }
}
