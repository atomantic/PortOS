import { useEffect } from 'react';
import { LANGUAGES } from './codePanelLanguages';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';
import { showBoardUndoToast } from '../ui/BoardUndoToast';

export default function useCodeDemoSong({ code, language, initialLanguage, replaceCode, busy, loadDemo, onDemoLoaded, initialStored }) {
  // Put the shipped demo song in the editor. Code it replaces (in any
  // language) comes back, language and all, from the toast's Undo, so loading
  // the demo never silently loses work.
  const loadDemoSong = (target, previous = { code, language }, demo = LANGUAGES[target]?.demo) => {
    if (!demo) return;
    replaceCode(demo.song, { target, newSong: true });
    const kept = previous?.code?.trim() && (previous.code !== demo.song || previous.language !== target) ? previous : null;
    showBoardUndoToast(`Loaded "${demo.title}". Press Play to hear it.`, kept && (async () => {
      replaceCode(kept.code, { target: kept.language, newSong: true });
      return true;
    }), !!kept);
  };

  // A demo link (`/music/daw/code/synth?demo=1`) opens that language with its demo
  // loaded; a link that names no language with a demo gets the PortOS Synth one.
  useEffect(() => {
    if (!loadDemo) return;
    if (!busy) loadDemoSong(LANGUAGES[currentLanguage(initialLanguage)]?.demo ? currentLanguage(initialLanguage) : 'synth', initialStored.replaced || { code, language });
    onDemoLoaded?.();
  }, [loadDemo]);

  return loadDemoSong;
}
