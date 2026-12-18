import { useEffect, useRef, useState } from 'react';
import { LANGUAGES, supportsCodeLanguage } from './codePanelLanguages';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';
import { SONG_SYNTH_TEMPLATE } from '../../../../server/lib/songSynth/songSynthDemo.js';
import { showBoardUndoToast } from '../musicVideo/BoardUndoToast';

export default function useCodeSongLibrary({ code, language, initialLanguage, replaceCode, busy,
  take, lengthTypedRef, setLengthInput, loadDemo, onDemoLoaded, initialStored, remixSong, onRemixLoaded, onSongLoaded }) {
  const [loadedTitle, setLoadedTitle] = useState('');
  const loadedSongRef = useRef(null);
  const appliedRemixRef = useRef(null);

  // Put the shipped demo song in the editor. Code it replaces (in any
  // language) comes back, language and all, from the toast's Undo, so loading
  // the demo never silently loses work.
  const loadDemoSong = (target, previous = { code, language }, demo = LANGUAGES[target]?.demo, onUndo = null, notify = true) => {
    if (!demo) return;
    replaceCode(demo.song, { target, clearHistory: true, notify });
    const kept = previous?.code?.trim() && (previous.code !== demo.song || previous.language !== target) ? previous : null;
    showBoardUndoToast(demo.toast || `Loaded "${demo.title}". Press Play to hear it.`, kept && (async () => {
      replaceCode(kept.code, { target: kept.language, clearHistory: true, notify });
      onUndo?.(kept.language);
      return true;
    }), !!kept);
  };

  // A song picked in the library, a demo or a saved take, loads the same way. The
  // parent learns which saved track it came from, so the next take joins that track.
  const loadLibrarySong = (song, toast = '', notify = true) => {
    const target = currentLanguage(song.language);
    if (!supportsCodeLanguage(target)) return;
    take.clearCreatedTrack();
    lengthTypedRef.current = false;
    // Undo puts the earlier code back, so it also puts back which song that code was.
    const earlier = loadedSongRef.current;
    const loaded = { title: song.title, trackId: song.trackId || null, ...(song.renderId && { renderId: song.renderId, language: target }) };
    const remember = (which, editorLanguage) => {
      loadedSongRef.current = which;
      setLoadedTitle(which?.title || '');
      onSongLoaded?.(which, editorLanguage);
    };
    // The studio host keeps the selected take and language in one URL update.
    loadDemoSong(target, undefined, { title: song.title, song: song.code, toast }, (previousLanguage) => remember(earlier, previousLanguage), notify && !onSongLoaded);
    if (target === 'supercollider') {
      loaded.code = song.code;
      loaded.seed = song.seed;
      if (Number.isFinite(song.durationSec)) setLengthInput(String(song.durationSec));
    }
    remember(loaded, target);
    return target;
  };

  useEffect(() => {
    if (!remixSong) {
      appliedRemixRef.current = null;
      return;
    }
    if (busy || appliedRemixRef.current === remixSong) return;
    appliedRemixRef.current = remixSong;
    const target = loadLibrarySong(remixSong, '', false);
    if (target) onRemixLoaded?.(target);
  }, [remixSong, busy]);
  // Start in the selected language, without reusing the saved track's identity.
  const startNewTrack = (target = language) => loadLibrarySong({
    title: '', language: target, code: target === 'synth' ? SONG_SYNTH_TEMPLATE : '',
  }, target === 'synth' ? 'Started a new track. Press Play to hear it.' : 'Started a new track. Describe it or enter code.');

  // A demo link (`/music/daw/code/synth?demo=1`) opens that language with its demo
  // loaded; a link that names no language with a demo gets the PortOS Synth one.
  useEffect(() => {
    if (!loadDemo) return;
    if (!busy) loadDemoSong(LANGUAGES[currentLanguage(initialLanguage)]?.demo ? currentLanguage(initialLanguage) : 'synth', initialStored.replaced || { code, language });
    onDemoLoaded?.();
  }, [loadDemo]);

  return { loadedTitle, loadedSongRef, loadDemoSong, loadLibrarySong, startNewTrack };
}
