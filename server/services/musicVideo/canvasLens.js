/** The one-pass post stack for generated Canvas 2D sections. Serialized into the owned composition page. */

export const CANVAS_LENS_LIMITS = Object.freeze({ bloom: 2, chromatic: 64, fringeBlur: 16, blockShift: 240, bands: 128, seed: 0xffffffff, rgbSplit: 64 });

export function createCanvasLens(limits) {
  const vertex = `#version 300 es
  out vec2 uv;
  void main() {
    vec2 point = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(point * 2.0 - 1.0, 0.0, 1.0);
    uv = vec2(point.x, 1.0 - point.y);
  }`;
  const fragment = `#version 300 es
  precision highp float;
  precision highp int;
  in vec2 uv;
  out vec4 color;
  uniform sampler2D image;
  uniform vec2 invSize;
  uniform vec2 direction;
  uniform vec2 radial;
  uniform float amount;
  uniform float soft;
  uniform float rgbSplit;
  uniform float blockShift;
  uniform float bands;
  uniform uint seed;
  uniform uint frame;
  uniform float bloom;
  uniform float threshold;
  uniform float unit;

  float noise(uint value) {
    value = (value ^ (value >> 16u)) * 0x7feb352du;
    value = (value ^ (value >> 15u)) * 0x846ca68bu;
    return float((value ^ (value >> 16u)) & 0xffffffu) / 16777215.0;
  }

  vec3 highlight(vec2 p) {
    vec3 sampleColor = texture(image, p).rgb;
    float peak = max(max(sampleColor.r, sampleColor.g), sampleColor.b);
    return sampleColor * max(0.0, peak - threshold);
  }

  void main() {
    vec2 point = uv;
    if (blockShift > 0.0) {
      uint band = uint(floor(uv.y * bands));
      float offset = (noise(seed ^ (frame * 0x9e3779b9u) ^ (band * 0x85ebca6bu)) * 2.0 - 1.0) * blockShift;
      point.x = fract(point.x + offset * invSize.x);
    }
    vec4 base = texture(image, point);
    if (amount > 0.0 || rgbSplit > 0.0) {
      vec2 axis = radial.x > 0.0 ? (uv - 0.5) * radial : direction;
      vec2 shift = (axis * amount + vec2(rgbSplit, 0.0)) * invSize;
      vec2 red = point - shift, blue = point + shift;
      base.r = texture(image, red).r;
      base.b = texture(image, blue).b;
      if (soft > 0.0) {
        vec2 fringe = axis * soft * invSize;
        base.r = base.r * 0.5 + 0.25 * (texture(image, red - fringe).r + texture(image, red + fringe).r);
        base.b = base.b * 0.5 + 0.25 * (texture(image, blue - fringe).b + texture(image, blue + fringe).b);
      }
    }
    if (bloom > 0.0) {
      vec2 near = invSize * unit * 5.0, far = invSize * unit * 13.0;
      vec3 glow = highlight(point) * 0.2;
      glow += 0.12 * (highlight(point + vec2(near.x, 0.0)) + highlight(point - vec2(near.x, 0.0))
        + highlight(point + vec2(0.0, near.y)) + highlight(point - vec2(0.0, near.y)));
      glow += 0.08 * (highlight(point + far) + highlight(point - far)
        + highlight(point + vec2(far.x, -far.y)) + highlight(point + vec2(-far.x, far.y)));
      base.rgb += glow * bloom;
    }
    color = base;
  }`;

  // Only finite own data fields reach WebGL, even if section code supplies other values.
  const own = (object, key) => object && typeof object === 'object' ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined;
  const number = (object, key, max, fallback = 0) => {
    const value = own(object, key);
    return Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : fallback;
  };
  function normalize(lens) {
    const bloom = number(lens, 'bloom', limits.bloom);
    const rgbSplit = number(lens, 'rgbSplit', limits.rgbSplit);
    const chromatic = own(lens, 'chromatic'), blockShift = own(lens, 'blockShift');
    const chromaticAmount = number(chromatic, 'amount', limits.chromatic);
    const blockAmount = number(blockShift, 'amount', limits.blockShift);
    const angle = own(chromatic, 'angle');
    if (!(bloom || rgbSplit || chromaticAmount || blockAmount)) return null;
    return {
      ...(bloom > 0 ? { bloom, bloomThreshold: number(lens, 'bloomThreshold', 1, 0.7) } : {}),
      ...(chromaticAmount > 0 ? { chromatic: {
        amount: chromaticAmount, mode: own(chromatic, 'mode') === 'radial' ? 'radial' : 'linear',
        angle: Number.isFinite(angle) ? angle % 360 : 0, fringeBlur: number(chromatic, 'fringeBlur', limits.fringeBlur),
      } } : {}),
      ...(blockAmount > 0 ? { blockShift: { amount: blockAmount, bands: Math.max(1, Math.round(number(blockShift, 'bands', limits.bands, 12))),
        seed: Math.floor(number(blockShift, 'seed', limits.seed)) } } : {}),
      ...(rgbSplit > 0 ? { rgbSplit } : {}),
    };
  }

  let gpu;
  function initialize() {
    const output = document.createElement('canvas');
    output.width = 0;
    output.height = 0;
    const gl = output.getContext('webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
    if (!gl) throw new Error('Canvas lens requires WebGL2');
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`Canvas lens shader compilation failed: ${gl.getShaderInfoLog(shader)}`);
      return shader;
    };
    const program = gl.createProgram();
    const vs = compile(gl.VERTEX_SHADER, vertex), fs = compile(gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Canvas lens shader linking failed');
    gl.useProgram(program);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const uniforms = Object.fromEntries(['invSize', 'direction', 'radial', 'amount', 'soft', 'rgbSplit',
      'blockShift', 'bands', 'seed', 'frame', 'bloom', 'threshold', 'unit'].map(name => [name, gl.getUniformLocation(program, name)]));
    return { output, gl, uniforms };
  }

  function apply(ctx, frame, settings) {
    const { canvas } = ctx;
    const { width, height } = canvas;
    const { output, gl, uniforms } = gpu ||= initialize();
    if (gl.isContextLost()) throw new Error('Canvas lens WebGL2 context was lost');
    if (output.width !== width || output.height !== height) {
      output.width = width; output.height = height;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.viewport(0, 0, width, height);
    const { chromatic, blockShift, bloom, bloomThreshold, rgbSplit } = settings;
    const unit = Math.min(width, height) / 1080;
    const angle = (chromatic?.angle ?? 0) * Math.PI / 180;
    gl.uniform2f(uniforms.invSize, 1 / width, 1 / height);
    gl.uniform2f(uniforms.direction, Math.cos(angle), Math.sin(angle));
    const radial = chromatic?.mode === 'radial' ? 2 / Math.hypot(width, height) : 0;
    gl.uniform2f(uniforms.radial, radial * width, radial * height);
    gl.uniform1f(uniforms.amount, (chromatic?.amount ?? 0) * unit);
    gl.uniform1f(uniforms.soft, (chromatic?.fringeBlur ?? 0) * unit);
    gl.uniform1f(uniforms.rgbSplit, (rgbSplit ?? 0) * unit);
    gl.uniform1f(uniforms.blockShift, (blockShift?.amount ?? 0) * unit);
    gl.uniform1f(uniforms.bands, blockShift?.bands ?? 1);
    gl.uniform1ui(uniforms.seed, blockShift?.seed ?? 0);
    gl.uniform1ui(uniforms.frame, frame);
    gl.uniform1f(uniforms.bloom, bloom ?? 0);
    gl.uniform1f(uniforms.threshold, bloomThreshold ?? 1);
    gl.uniform1f(uniforms.unit, unit);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    ctx.save();
    try {
      ctx.resetTransform();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'copy';
      ctx.filter = 'none';
      ctx.drawImage(output, 0, 0);
    } finally { ctx.restore(); }
  }

  return {
    normalize, apply,
    dispose() {
      gpu?.gl.getExtension('WEBGL_lose_context')?.loseContext();
      gpu = undefined;
    },
  };
}
