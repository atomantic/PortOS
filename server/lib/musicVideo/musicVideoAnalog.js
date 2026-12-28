/** Short tape and CRT signal failures for shot effects, with the same normalized geometry in the canvas and the footage finish. */

const black = (x, y, w, h) => ({ x, y, w, h, color: '000000', alpha: 1 });

function fold(y, amount, wedge = false) {
  return {
    signal: { kind: 'fold', y, amount, wedge },
    blocks: [{ ...black(0, y, 1, 0.009), alpha: 0.72 }],
    bar: { y: y + 0.012, h: 0.003, alpha: 0.35 },
    lines: 0.21, chroma: Math.abs(amount) * 0.09,
  };
}

// Signed shortest roll to the seam. The two sides belong to one moving picture.
// An occasional held row below the gap makes the vertical streaks travel with it.
function stack(y, gap, trail = 0) {
  return {
    roll: y > 0.5 ? y - 1 : y, wrap: true, carrierShift: true,
    blocks: [{ ...black(0, y - gap * 0.4, 1, gap), seam: true }],
    ...(trail ? { stretch: { y: y + gap * 0.6, h: trail } } : {}),
    lines: 0.14, chroma: 0.003,
  };
}

function slit(left, right, offset, opacity) {
  const mask = (x, end, y, h) => [black(0, y, x, h), black(end, y, 1 - end, h)];
  return {
    blocks: [
      { x: 0, y: 0, w: 1, h: 1, color: '0055ff', alpha: opacity * 0.38 },
      ...mask(left, right, 0, 0.58), ...mask(left + offset, right + offset, 0.58, 0.42),
      { ...black(0, 0.55, 1, 0.05), alpha: opacity },
    ],
    tears: [{ y: 0.58, h: 0.42, shift: offset }],
    carrierShift: true, chroma: 0.012 * opacity, lines: 0.48 * opacity, sat: 1 - opacity * 0.78,
  };
}

export const ANALOG_TRANSITION_STYLES = {
  'sync-fold': {
    lead: 3,
    frames: [fold(0.72, 0.025), fold(0.6, 0.075), fold(0.52, -0.16), fold(0.43, -0.46, true), fold(0.4, -0.12), fold(0.34, 0.035), fold(0.21, 0.009)],
  },
  'field-stack': {
    lead: 3,
    frames: [stack(0.93, 0.026), stack(0.71, 0.034, 0.06), stack(0.42, 0.045, 0.12),
      stack(0.42, 0.045), stack(0.36, 0.09, 0.07), stack(0.15, 0.052), stack(0.04, 0.02)],
  },
  'raster-contour': {
    lead: 4,
    frames: [[4, 0.2], [6, 0.47], [9, 0.7], [13, 0.97], [16, 1], [13, 0.89], [8, 0.52], [5, 0.24]]
      .map(([pitch, amount]) => ({ signal: { kind: 'contour', pitch, amount } })),
  },
  'chroma-unlock': {
    lead: 3,
    frames: [
      { chroma: 0.012, lines: 0.23 },
      { chroma: 0.052, sat: 1.56, tears: [{ y: 0.41, h: 0.18, shift: -0.08 }] },
      { signal: { kind: 'unlock', amount: 0.78, snow: 0.87, rainbow: 50 }, chroma: 0.068 },
      { signal: { kind: 'unlock', amount: 1, snow: 0.7 }, chroma: 0.041 },
      { signal: { kind: 'unlock', amount: 0.63, snow: 0.81, rainbow: 25 }, chroma: 0.023 },
      { lines: 0.31, sat: 0.16, bright: 0.72, chroma: 0.014 },
      { chroma: 0.004, sat: 0.55 },
    ].map(frame => ({ ...frame, carrierShift: true })),
  },
  'beam-slit': {
    lead: 3,
    frames: [slit(0.08, 0.91, 0.04, 0.25), slit(0.23, 0.61, 0.21, 0.63), slit(0.25, 0.39, 0.28, 0.9),
      slit(0.22, 0.29, 0.01, 1), slit(0.64, 0.73, -0.33, 0.94), slit(0.32, 0.79, -0.1, 0.69), slit(0.05, 0.91, -0.03, 0.26)],
  },
};

// These equations run only on damaged frames, before the normal fringe and tape layers.
// geq uses the same expression in each plane when only lum is given. W and H are plane-local.
export function analogSignalFilter({ kind, amount, y, wedge, pitch, snow, rainbow }, height) {
  if (!amount) return null;
  const k = Number(amount.toFixed(5));
  const nearest = ':interpolation=nearest';
  if (kind === 'fold') {
    const d = `(Y/H-${y})`;
    if (wedge) {
      const shift = `${k}*max(0,1-abs(${d}-0.34)/0.34)`;
      const plane = black => `'if(between(st(0,X-W*(${shift})),0,W-1),p(ld(0),Y),${black})'`;
      return `geq=lum=${plane(16)}:cb=${plane(128)}:cr=${plane(128)}${nearest}`;
    }
    const shift = `${k}*max(0,1-2.6*abs(${d}))*(sin(24*${d})+0.065*sin(583*${d}))`;
    return `geq=lum='p(mod(X+W*(1-(${shift}))+0.5,W),Y)'${nearest}`;
  }
  const mix = (target) => `p(X,Y)+${k}*((${target})-p(X,Y))`;
  if (kind === 'contour') {
    const gap = Math.max(3, pitch * height / 1080);
    const phase = `Y/${gap}+${k}*(p(X,Y)-16)/285`;
    const trace = `16+clip(1.6*(p(X,Y)-46),0,219)*pow(max(0,cos(2*PI*(${phase}))),2)`;
    return `geq=lum='${mix(trace)}':cb='${mix(138)}':cr='${mix(115)}'${nearest}`;
  }
  // A folded intensity curve keeps the brightest highlights bright. The RF band
  // uses a spatial hash keyed to this exposure, so repeated frames keep their grain.
  const grain = `32+mod(pow(mod(73*X+151*Y+997*${snow},4093),2)*157,4093)/21`;
  const solar = `16+abs(219-2*(clip(p(X,Y),16,235)-16))`;
  const target = (picture, noise) => mix(`if(lt(Y/H,${snow}),${picture},${noise})`);
  const phase = '29*X/W+0.7*sin(46*Y/H)+0.5*sin(482*Y/H)';
  const dye = (base, wave) => `clip(${base}-p(X,Y)${rainbow ? `+${rainbow}*${wave}(${phase})` : ''},16,240)`;
  return `geq=lum='${target(solar, grain)}':cb='${target(dye(276, 'sin'), 141)}':cr='${target(dye(222, 'cos'), 117)}'${nearest}`;
}
