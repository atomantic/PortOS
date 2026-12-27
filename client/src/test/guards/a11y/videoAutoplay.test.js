/**
 * Rule: Raw `<video>` elements must not use `autoPlay` outside `src/components/AccessibleVideo.jsx`.
 * Fix: Replace `<video autoPlay ...>` with `<AccessibleVideo autoPlay ...>` so playback honors
 * `prefers-reduced-motion` (WCAG 2.2 SC 2.3.3 / SCR40) and exposes a pause/play toggle when native
 * `controls` are omitted (WCAG 2.2 SC 2.2.2 / G4 / G186).
 */

import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, rawSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';

const SHARED_PRIMITIVE = 'src/components/AccessibleVideo.jsx';

// Pre-existing intentional exceptions outside the eleven looping studio players.
// This allowlist only shrinks: migrate a file to AccessibleVideo and remove its entry.
const PREEXISTING_RAW_AUTOPLAY_ALLOWLIST = new Set([
  // Live WebRTC screen-vision viewfinder inside a "click to stop sharing" button.
  'src/components/voice/SatPhoneViewfinder.jsx',
  // Explicit user click-to-play players (mounted only after pressing Play).
  'src/components/moodBoard/MoodBoardItemCard.jsx',
  'src/components/musicVideo/RenderedSoFarPlayer.jsx',
  // Hover/focus-triggered thumbnail preview inside a card button. It renders only when
  // prefers-reduced-motion is off (usePrefersReducedMotion); under reduced motion the still stays.
  'src/components/musicVideo/scene/SceneTakeCard.jsx',
  // Prop-driven scene preview player.
  'src/components/creative-director/ScenePreview.jsx',
]);

// Matches `autoPlay`, `autoPlay={true}`, `autoPlay={cond}`, etc., while ignoring `autoPlay={false}`.
const HAS_AUTOPLAY_RE = /(?:^|\s)autoPlay(?=\s*=\s*(?!\{\s*false\s*\})|[\s/>]|$)/;

const rawAutoplayOffenders = (src) => {
  const out = [];
  for (const node of forEachOpeningTag(src, 'video')) {
    if (HAS_AUTOPLAY_RE.test(node.tag)) {
      out.push(`${lineOf(src, node.index)}: raw <video> with autoPlay`);
    }
  }
  return out;
};

describe('a11y conventions: videoAutoplay', () => {
  it('probe: flags raw <video autoPlay> and allows AccessibleVideo or non-autoPlay <video>', () => {
    expect(rawAutoplayOffenders('<video autoPlay muted loop playsInline src={u} />')).toHaveLength(1);
    expect(rawAutoplayOffenders('<video autoPlay={cond} muted src={u} />')).toHaveLength(1);
    expect(rawAutoplayOffenders('<video autoPlay={true} src={u} />')).toHaveLength(1);
    expect(rawAutoplayOffenders('<video autoPlay={false} src={u} />')).toEqual([]);
    expect(rawAutoplayOffenders('<video controls src={u} />')).toEqual([]);
    expect(rawAutoplayOffenders('<AccessibleVideo autoPlay muted loop playsInline src={u} />')).toEqual([]);
    expect(rawAutoplayOffenders('// <video autoPlay src={u} />')).toEqual([]);
  });

  it('uses AccessibleVideo instead of raw <video autoPlay>', () => {
    const offenders = [];
    for (const file of trackedJsxFiles()) {
      if (file === SHARED_PRIMITIVE || PREEXISTING_RAW_AUTOPLAY_ALLOWLIST.has(file)) continue;
      if (!rawSourceOf(file).includes('<video')) continue;
      for (const o of rawAutoplayOffenders(maskedSourceOf(file))) {
        offenders.push(`${file}:${o}`);
      }
    }
    expect(
      offenders,
      'Use <AccessibleVideo> (client/src/components/AccessibleVideo.jsx) instead of raw <video autoPlay>:\n'
        + offenders.join('\n'),
    ).toEqual([]);
  });

  it('keeps no stale entries in PREEXISTING_RAW_AUTOPLAY_ALLOWLIST', () => {
    const tracked = new Set(trackedJsxFiles());
    const stale = [];
    for (const file of PREEXISTING_RAW_AUTOPLAY_ALLOWLIST) {
      if (!tracked.has(file) || rawAutoplayOffenders(maskedSourceOf(file)).length === 0) {
        stale.push(file);
      }
    }
    expect(
      stale,
      'PREEXISTING_RAW_AUTOPLAY_ALLOWLIST entries that no longer render raw <video autoPlay> — delete them:\n'
        + stale.join('\n'),
    ).toEqual([]);
  });
});
