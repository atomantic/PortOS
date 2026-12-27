/** Fill the source gallery asset's missing prompt, never overwrite an operator's edit. */
import { hasMediaPrompt } from '../lib/mediaPromptPresence.js';

// Capture the video row identity before inference; a source referenced only
// by filename (e.g. a mood board) may or may not have a gallery record.
export async function captureMediaPromptAsset({ sourceKind, filename, videoId, targets }) {
  if (!targets.includes(sourceKind) || sourceKind === 'upload') return null;
  if (sourceKind === 'image') return { kind: 'image', filename };
  const { getHistoryItem, loadHistory } = await import('./videoGen/history.js');
  let row;
  if (videoId) row = await getHistoryItem(videoId);
  else {
    const matches = (await loadHistory()).filter(item => item.filename === filename);
    if (matches.length === 1) [row] = matches;
  }
  if (!row || row.pendingDelete || (filename && row.filename !== filename)) return null;
  return { kind: 'video', id: row.id, filename: row.filename };
}

export async function saveAnalyzedAssetPrompt(target, result) {
  if (!target) return null;
  const prompt = target.kind === 'image' ? result.imagePrompt : result.videoPrompt;
  if (!hasMediaPrompt(prompt)) return null;
  // Each existing writer re-reads inside its own serialization queue, so a
  // manual prompt, a concurrent batch analysis or a delete always wins.
  const written = target.kind === 'image'
    ? await (await import('./imageGen/localGallery.js')).updateImagePrompt(target.filename, prompt, { onlyIfMissing: true })
    : await (await import('./videoGen/historyOps.js')).updateHistoryItemPrompt(target.id, prompt, { onlyIfMissing: true, expectedFilename: target.filename });
  return written ? { ...target, prompt: written.prompt } : null;
}
