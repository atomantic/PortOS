/** Compile one moving tape treatment into a single timeline-enabled YUV filter for its entire run. */

// All literals come from bounded numeric coefficients. Keep even tiny fractions out of exponential notation.
const num = value => String(Number(value.toFixed(8)));
const wave = cycles => `sin(2*PI*(${cycles}))`;

// N counts input frames even while geq is disabled. An excerpt can begin partway through a pass.
export function signalTuningFilter(t, origin, height, period) {
  const elapsed = `(N-(${origin}))`;
  const age = period ? `mod(${elapsed},${period})` : elapsed;
  const time = `(${num(t.phase)}+${num(t.advance)}*${age})`;
  const [u, v] = t.vertical ? ['X/W', 'Y/H'] : ['Y/H', 'X/W'];
  const center = `(${num(t.center)}+${num(t.step)}*${age})`;
  // All three planes have independent registers. Map displaced luma and chroma back to
  // the same point in the picture, even on the half-resolution 4:2:0 planes.
  const plane = (channel, ink) => {
    const ops = [];
    const keep = (n, expr) => {
      ops.push(`st(${n},${expr})`);
      return `ld(${n})`;
    };
    const luma = channel === 'lum';
    const moving = t.shift || t.carrier || (!luma && t.fringe);
    const d = moving || t.bandOnly ? keep(0, `(${u}-${center})/${num(t.width)}`) : '0';
    const band = moving || t.bandOnly ? keep(1, `clip(3-6*abs(${d}),0,1)`) : '1';
    const zone = t.bandOnly ? band : '1';
    const cycles = `${num(t.waves)}*${d}`;
    const bend = t.shift
      ? `${num(t.shift)}*${band}*(${wave(`${cycles}-${time}`)}+0.045*${wave(`11*${cycles}+1.35*${time}`)})` : '0';
    const across = t.carrier ? keep(2, `0.47*${wave(`9*${v}+${time}`)}+0.18*${wave(`27*${v}-1.7*${time}`)}`) : '0';
    const ripple = t.carrier ? `${num(t.carrier)}*${band}*${wave(`${luma ? 3 : 1}*(${num(t.density)}*${u}+${across}-${time})`)}` : '0';
    const warp = t.carrier ? `${num(t.carrier * 0.009)}*${band}*${across}` : '0';
    const [dx, dy] = t.vertical ? [warp, bend] : [bend, warp];
    const coordinate = (axis, extent, shift) => shift === '0' ? axis
      : keep(axis === 'X' ? 3 : 4, `mod(${axis}+floor(0.5-${extent}*(${shift}))+${extent},${extent})`);
    const x = coordinate('X', 'W', dx);
    const y = coordinate('Y', 'H', dy);
    const level = luma ? `p(${x},${y})` : `lum(${x}/SW,${y}/SH)`;
    const lum = luma || t.mix ? keep(5, `clip(((${level}-16)/219-0.5)*(1+${num(t.gain - 1)}*${zone})+0.5,0,1)`) : '0';
    const inkWeight = t.mix ? keep(6, `${num(t.mix)}*${zone}*min(${lum}/0.6,(1-${lum})/0.4)`) : '0';
    if (luma) {
      const line = t.lines ? `(1-${num(t.lines * 0.62)}*(1+cos(2*PI*${Math.min(229, Math.floor(height / 3))}*Y/H))/2)` : '1';
      const value = `(${lum}+${num(ink)}*${inkWeight})*${line}*(1-0.27*(${ripple}))`;
      ops.push(`clip(16.5+219*${value},16,235)`);
    } else {
      const split = t.fringe ? `clip(${x}+floor(0.5+${num(channel === 'cb' ? t.fringe : -t.fringe)}*W*${band}),0,W-1)` : x;
      const scale = `(1+${num(t.sat - 1)}*${zone})*(1-${num(t.mix)}*${zone})`;
      const value = `(p(${split},${y})-128)*${scale}+${num(ink)}*${inkWeight}+${channel === 'cb' ? 21 : -14}*(${ripple})`;
      ops.push(`clip(128.5+${value},16,240)`);
    }
    return `${channel}='${ops.join(';')}'`;
  };
  return `geq=${plane('lum', t.inkY)}:${plane('cb', t.inkU)}:${plane('cr', t.inkV)}:interpolation=nearest`;
}
