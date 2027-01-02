import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Film, Image as ImageIcon, Music } from '../icons';
import { LibraryTile, StillTile, AudioRow } from './VideoTimelineLanes';
import CollectionFilterSelect from '../media/CollectionFilterSelect';
import VideoTimelineSource from './VideoTimelineSource';
import TabPills, { TabPanel } from '../ui/TabPills';
import toast from '../ui/Toast';
import { assetUrl } from '../../lib/videoTimelineModel';
import ListLoadError from '../ui/ListLoadError';
import { UNSORTED_ID } from '../../lib/unsorted';
import useMounted from '../../hooks/useMounted';
import readAudioDuration from '../../lib/readAudioDuration';

const LIBRARY_TABS = [
  { id: 'clips', label: 'Clips', icon: Film },
  { id: 'stills', label: 'Stills', icon: ImageIcon },
  { id: 'audio', label: 'Audio', icon: Music },
];

const SHOW_MORE_BTN_CLASS = 'port-btn port-btn-secondary mt-2 min-h-[44px] w-full';


// One clip or song of the library plays at a time, and never together with the cut: `playersRef` holds the stop
// function of each side ({ stopCut, stopLibrary, stopSource, stopFit }), so neither has to render the other. `stopFit` ends
// the audition of a fitted score. `monitor` is the source monitor (`useSourceMonitor`) with what it needs to edit the cut.
export default function VideoTimelineLibrary({ library, playheadRef, playersRef, total, monitor = {} }) {
  const tabPrefix = useId();
  const {
    libraryTab, setLibraryTab, collections, collectionId, setCollectionId, clipQuery, setClipQuery, clips, imageQuery, setImageQuery, stills,
    usedClipIds, musicTracks, musicStatus, retryMusic,
    addClip, addStill, addOverlay, addBed,
  } = library;
  const addOverlayAtPlayhead = useCallback((image) => addOverlay(image, playheadRef.current, total), [addOverlay, playheadRef, total]);
  const audioRef = useRef(null);
  const playRequestRef = useRef(null);
  // `{ kind: 'clip' | 'song', id }` of what plays in the library.
  const [playing, setPlaying] = useState(null);
  const [audioQuery, setAudioQuery] = useState('');
  const visibleTracks = useMemo(() => {
    const needle = audioQuery.trim().toLowerCase();
    if (!needle) return musicTracks;
    return musicTracks.filter((track) => [track.title, track.label, track.filename, track.artist]
      .some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)));
  }, [musicTracks, audioQuery]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    return () => {
      playRequestRef.current = null;
      audio.pause();
    };
  }, [libraryTab]);

  const stopAudition = useCallback(() => {
    playersRef.current.stopSource?.();
    playRequestRef.current = null;
    audioRef.current?.pause();
    setPlaying(null);
  }, [playersRef]);
  useEffect(() => {
    const players = playersRef.current;
    players.stopLibrary = stopAudition;
    return () => { players.stopLibrary = null; };
  }, [playersRef, stopAudition]);

  const stopOthers = useCallback(() => {
    const { stopCut, stopSource, stopFit } = playersRef.current;
    stopCut?.();
    stopSource?.();
    stopFit?.();
  }, [playersRef]);
  const stopForSource = useCallback(() => {
    stopOthers();
    stopAudition();
  }, [stopOthers, stopAudition]);

  const playClip = useCallback((clip) => {
    stopOthers();
    setPlaying({ kind: 'clip', id: clip.id });
  }, [stopOthers]);
  const reportClipError = useCallback(() => {
    stopAudition();
    toast.error('Could not play this video file.');
  }, [stopAudition]);
  const addLibraryClip = useCallback((clip) => {
    stopAudition();
    addClip(clip);
  }, [addClip, stopAudition]);

  const toggleAudition = useCallback((track) => {
    if (playing?.kind === 'song' && playing.id === track.filename) {
      stopAudition();
      return;
    }
    const audio = audioRef.current;
    const src = assetUrl('music', track.filename);
    if (!audio || !src) return;
    if (audio.getAttribute('src') !== src) {
      audio.pause();
      audio.src = src;
    }
    stopOthers();
    const request = audio.play();
    playRequestRef.current = request;
    setPlaying({ kind: 'song', id: track.filename });
    request.catch(() => {
      if (playRequestRef.current !== request) return;
      stopAudition();
      toast.error('Could not play this audio file.');
    });
  }, [playing, stopOthers, stopAudition]);

  const changeLibraryTab = (tab) => {
    if (tab !== libraryTab) stopAudition();
    setLibraryTab(tab);
  };
  const mounted = useMounted();
  const readingRef = useRef(new Set());
  const addBedAtPlayhead = useCallback(async (track) => {
    stopAudition();
    const playhead = playheadRef.current;
    if (track.durationSec > 0) { addBed(track, playhead, total); return; }
    // Most library files have no stored length, so read it from the file before placing it.
    if (readingRef.current.has(track.filename)) return;
    readingRef.current.add(track.filename);
    const durationSec = await readAudioDuration(assetUrl('music', track.filename));
    readingRef.current.delete(track.filename);
    if (mounted.current) addBed(durationSec ? { ...track, durationSec } : track, playhead, total);
  }, [addBed, mounted, playheadRef, stopAudition, total]);

  const collectionRef = useRef(null);
  const chooseCollection = (id) => {
    stopAudition();
    setCollectionId(id);
  };
  const chosenCollection = collections.find((c) => c.id === collectionId);
  const emptyCollection = (what, query) => (
    <>
      {what === 'clips' && !query.trim() && chosenCollection?.counts.video > 0
        ? `“${chosenCollection.name}” holds only finished cuts or hidden videos. They are not listed here.`
        : `No ${what}${query.trim() ? ' match your search' : ''} in “${collectionId === UNSORTED_ID ? 'Unsorted' : chosenCollection?.name}”.`}
      <button
        type="button"
        onClick={() => { collectionRef.current?.focus(); chooseCollection(''); }}
        className="block min-h-[44px] text-port-accent"
      >
        All media
      </button>
    </>
  );

  const catalogNotice = ({ loadFailure, pending, retry }) => {
    if (!loadFailure) return null;
    return (
      <div role="status" className="text-xs text-port-error px-1 py-2 flex flex-wrap items-center gap-2">
        <span>{loadFailure}</span>
        <button
          type="button"
          onClick={retry}
          disabled={pending}
          className="min-h-[44px] text-port-accent disabled:opacity-50"
        >
          {pending ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    );
  };
  return (
    <div
      id="timeline-library"
      className="@[1004px]/timeline:-order-1 min-w-0 bg-port-card/50 border border-port-border rounded-lg p-2 max-h-[600px] overflow-y-auto"
    >
      {monitor.source && (
        <VideoTimelineSource
          key={monitor.source.clip.id}
          source={monitor.source}
          onMark={monitor.markSource}
          onClose={monitor.closeSource}
          onStart={stopForSource}
          playersRef={playersRef}
          playheadRef={playheadRef}
          sourceEdit={monitor.sourceEdit}
          metaFor={monitor.metaFor}
          onLoadSaved={monitor.onLoadSaved}
        />
      )}
      {/* The shared TabPills owns the roving tabindex + arrow-key contract —
          never roll a tab bar (client/src/AGENTS.md). */}
      <TabPills
        variant="pills"
        size="xs"
        tabs={LIBRARY_TABS}
        activeTab={libraryTab}
        onChange={changeLibraryTab}
        ariaLabel="Clip library"
        controlsIdPrefix={tabPrefix}
        className="mb-2"
      />

      <TabPanel prefix={tabPrefix} tabId={libraryTab}>
        {libraryTab !== 'audio' && (
          <CollectionFilterSelect
            ref={collectionRef}
            collections={collections}
            offers={({ counts }) => counts[libraryTab === 'clips' ? 'video' : 'image'] > 0}
            value={collectionId}
            onChange={chooseCollection}
            className="mb-2"
          />
        )}
        {libraryTab === 'clips' && (
          <>
            <label htmlFor="timeline-clip-search" className="sr-only">Search clips</label>
            <input
              id="timeline-clip-search"
              value={clipQuery}
              onChange={event => { stopAudition(); setClipQuery(event.target.value); }}
              placeholder="Search clips…"
              className="w-full p-2 mb-2 bg-port-bg border border-port-border rounded"
            />
            {clips.error && catalogNotice({ loadFailure: "Couldn't load your clips.", pending: clips.loading, retry: clips.retry })}
            {clips.items.length > 0 ? (
              <div className="grid grid-cols-1 gap-2">
                {clips.items.map(({ data: clip }) => (
                  <div key={clip.id} className={usedClipIds.has(clip.id) ? 'ring-1 ring-port-accent/40 rounded-md' : ''}>
                    <LibraryTile
                      clip={clip}
                      isPlaying={playing?.kind === 'clip' && playing.id === clip.id}
                      onPlay={playClip}
                      onPlayError={reportClipError}
                      onAdd={addLibraryClip}
                      onOpenSource={monitor.openSource}
                    />
                  </div>
                ))}
              </div>
            ) : !clips.error && (
              <div className="text-xs text-port-text-muted px-1 py-4">
                {clips.loading ? 'Loading clips…' : collectionId ? emptyCollection('clips', clipQuery) : clipQuery.trim() ? 'No clips match your search.' : 'No clips. Generate some on the Video page.'}
              </div>
            )}
            {clips.hasMore && !clips.error && (
              <button type="button" onClick={clips.loadMore} disabled={clips.loading} className={SHOW_MORE_BTN_CLASS}>
                Show more ({clips.total - clips.items.length} remaining)
              </button>
            )}
          </>
        )}

        {libraryTab === 'stills' && (
          <>
            <div>
              <label htmlFor="timeline-image-search" className="sr-only">Search images</label>
              <input id="timeline-image-search" value={imageQuery} onChange={event => setImageQuery(event.target.value)} placeholder="Search images…" className="w-full p-2 mb-2 bg-port-bg border border-port-border rounded" />
              {stills.error && <ListLoadError what="images" error={stills.error} onRetry={stills.retry} />}
            </div>
            {stills.items.length > 0 ? (
              <div className="grid grid-cols-1 gap-2">
                {stills.items.map((image) => (
                  <StillTile key={image.filename} image={image} onAddStill={addStill} onAddOverlay={addOverlayAtPlayhead} />
                ))}
              </div>
            ) : !stills.error && (
              <div className="text-xs text-port-text-muted px-1 py-4">
                {stills.loading ? 'Loading images…' : collectionId ? emptyCollection('images', imageQuery) : imageQuery.trim() ? 'No images match your search.' : 'No images. Generate some on the Image page.'}
              </div>
            )}
            {stills.hasMore && !stills.error && <button type="button" onClick={stills.loadMore} disabled={stills.loading} className={SHOW_MORE_BTN_CLASS}>Show more ({stills.total - stills.items.length} remaining)</button>}
          </>
        )}

        {libraryTab === 'audio' && (
          <>
            <audio ref={audioRef} preload="none" onEnded={stopAudition} />
            <label htmlFor="timeline-audio-search" className="sr-only">Search audio</label>
            <input
              id="timeline-audio-search"
              value={audioQuery}
              onChange={event => { stopAudition(); setAudioQuery(event.target.value); }}
              placeholder="Search audio…"
              className="w-full p-2 mb-2 bg-port-bg border border-port-border rounded"
            />
            {catalogNotice({ ...musicStatus, retry: retryMusic })}
            {musicTracks.length === 0 ? (
              !musicStatus.loadFailure && <div className="text-xs text-port-text-muted px-1 py-4">No audio in the shared music library.</div>
            ) : visibleTracks.length === 0 ? (
              <div className="text-xs text-port-text-muted px-1 py-4">No audio matches your search.</div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5">
                {visibleTracks.map((track) => (
                  <AudioRow
                    key={track.filename}
                    track={track}
                    isPlaying={playing?.kind === 'song' && playing.id === track.filename}
                    onToggleAudition={toggleAudition}
                    onAdd={addBedAtPlayhead}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </TabPanel>
    </div>
  );
}
