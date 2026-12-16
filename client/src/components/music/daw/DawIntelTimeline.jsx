/**
 * DawIntelTimeline — the arrangement timeline with the selected take's audio intelligence on it:
 * the analysis' finer waveform peaks on its clips, and the synced Lyrics & Chords lane below the
 * lanes. Without a library take selected it is the plain timeline.
 */

import { useMemo } from 'react';
import DawLyricsLane from './DawLyricsLane';
import DawTimeline from './DawTimeline';
import { withIntelPeaks } from './dawIntel.js';
import { useDawIntel } from './DawIntelProvider';

export default function DawIntelTimeline({ sources, ...props }) {
  const intel = useDawIntel();
  const record = intel?.data.intel;
  const { pxPerSec } = props;
  const shown = useMemo(
    () => (record?.audioAnalysis ? withIntelPeaks(sources, { audioFilename: record.audioFilename, durationSec: record.audioAnalysis.durationSec, waveformPeaks: record.waveformPeaks }, pxPerSec) : sources),
    [sources, record, pxPerSec],
  );
  const footer = intel?.target ? (
    <DawLyricsLane engine={props.engine} playing={props.playing} pxPerSec={pxPerSec} seconds={props.seconds} revision={props.positionRevision} onSeek={props.onSeek} />
  ) : null;
  return <DawTimeline {...props} sources={shown} footer={footer} />;
}
