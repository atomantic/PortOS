import { useState, useEffect } from 'react';
import { getMemoryMastery, getMemoryItem, attestMemoryMastery } from '../../../services/apiMeatspace.js';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonCard, SkeletonRegion, SkeletonRows } from '../../ui/Skeleton';
import { ElementsSongMain } from './elementsSong/ElementsPeriodicTable';
import LearnMode from './elementsSong/LearnMode';
import ElementStudyMode from './elementsSong/ElementStudyMode';
import ElementFlashMode from './elementsSong/ElementFlashMode';
import FillBlankMode from './elementsSong/FillBlankMode';

export { elementMasteryProgress, recommendedElementsMode, selectElementFlashDeck } from './elementsSong/elementsData';

export default function ElementsSong({ item: itemProp, onBack, loadItemOnMount, mode, onSelectMode, onExitMode, onContinue, onPracticeStart }) {
  const [loadedItem, setLoadedItem] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const item = itemProp || loadedItem;
  const [mastery, setMastery] = useState(item?.mastery || { overallPct: 0, chunks: {}, elements: {} });

  useEffect(() => {
    if (itemProp || !loadItemOnMount) return undefined;
    let active = true;
    setLoadFailed(false);
    getMemoryItem('elements-song', { silent: true }).then(data => {
      if (!active) return;
      if (data) { setLoadedItem(data); setMastery(data.mastery || { overallPct: 0, chunks: {}, elements: {} }); }
      else setLoadFailed(true);
    }).catch(err => {
      console.warn('⚠️ Failed to load elements song: ' + err.message);
      if (active) setLoadFailed(true);
    });
    return () => { active = false; };
  }, [itemProp, loadItemOnMount, loadAttempt]);

  useEffect(() => {
    if (!item?.id) return undefined;
    let active = true;
    getMemoryMastery(item.id, { silent: true }).then(m => { if (m && active) setMastery(m); }).catch(err => console.warn('⚠️ Failed to load mastery: ' + err.message));
    return () => { active = false; };
  }, [item?.id]);

  function handlePracticeComplete(newMastery, continueDaily = false) {
    if (newMastery) setMastery(newMastery);
    if (continueDaily) onContinue();
    else onExitMode();
  }

  async function handleAttestMastery() {
    const result = await attestMemoryMastery(item.id, { silent: true });
    if (result?.mastery) setMastery(result.mastery);
    return result;
  }

  if (!item && loadFailed) {
    return <ListLoadError className="m-4" what="elements" onRetry={() => setLoadAttempt(n => n + 1)} />;
  }

  if (!item) {
    return (
      <SkeletonRegion label="Loading Elements Song" className="max-w-3xl mx-auto space-y-4">
        <SkeletonCard titleWidthClass="w-1/3" lineWidths={['w-2/3', 'w-1/2']} />
        <SkeletonRows rows={3} columnWidthClasses={['flex-1', 'w-24', 'w-16']} />
      </SkeletonRegion>
    );
  }

  if (mode === 'learn') return <LearnMode item={item} onBack={onExitMode} onComplete={handlePracticeComplete} onPracticeStart={onPracticeStart} />;
  if (mode === 'element-study') return <ElementStudyMode item={item} mastery={mastery} onBack={onExitMode} onComplete={handlePracticeComplete} onPracticeStart={onPracticeStart} />;
  if (mode === 'element-flash') return <ElementFlashMode item={item} mastery={mastery} onBack={onExitMode} onComplete={handlePracticeComplete} onPracticeStart={onPracticeStart} />;
  if (mode === 'fill-blank') return <FillBlankMode item={item} onBack={onExitMode} onComplete={handlePracticeComplete} onPracticeStart={onPracticeStart} />;

  return <ElementsSongMain item={item} mastery={mastery} onSelectMode={onSelectMode} onBack={onBack} onAttestMastery={handleAttestMastery} />;
}

// Sum `{ attempts, correct }` mastery buckets into a single accuracy in [0,1].
// Returns null when nothing has been attempted, so "never practiced" stays
// distinguishable from "practiced and scored zero" (the sentinel rule in
