/** Line/chunk helpers shared by item creation and drill generation. Pure. */

export function findChunkForLine(item, lineIndex) {
  for (const chunk of item.content.chunks || []) {
    const [start, end] = chunk.lineRange;
    if (lineIndex >= start && lineIndex <= end) return chunk.id;
  }
  return null;
}

export function findElementForWord(word, elementMap) {
  if (!elementMap) return null;
  const clean = word.toLowerCase().replace(/[,.\s]/g, '');
  for (const [symbol, info] of Object.entries(elementMap)) {
    if (info.name.toLowerCase() === clean) return symbol;
  }
  return null;
}

/**
 * Auto-chunk content into learnable segments.
 * Splits on blank lines first (verse/stanza boundaries).
 * Falls back to groups of ~4 lines if no blank lines.
 */
export function autoChunk(lines) {
  const texts = lines.map(l => (typeof l === 'string' ? l : l.text) || '');

  // Check for blank-line boundaries
  const groups = [];
  let current = [];
  let startIdx = 0;
  for (let i = 0; i < texts.length; i++) {
    if (texts[i].trim() === '' && current.length > 0) {
      groups.push({ start: startIdx, end: i - 1 });
      current = [];
      startIdx = i + 1;
    } else if (texts[i].trim() !== '') {
      current.push(i);
    }
  }
  if (current.length > 0) {
    groups.push({ start: startIdx, end: texts.length - 1 });
  }

  // If blank-line splitting produced reasonable chunks (2+), use them
  if (groups.length >= 2) {
    return groups.map((g, i) => ({
      id: `chunk-${i + 1}`,
      lineRange: [g.start, g.end],
      label: `Part ${i + 1}`,
    }));
  }

  // Fallback: fixed-size groups of ~4 lines
  const chunkSize = 4;
  const chunks = [];
  for (let i = 0; i < lines.length; i += chunkSize) {
    const end = Math.min(i + chunkSize - 1, lines.length - 1);
    chunks.push({
      id: `chunk-${Math.floor(i / chunkSize) + 1}`,
      lineRange: [i, end],
      label: `Part ${Math.floor(i / chunkSize) + 1}`,
    });
  }
  return chunks;
}

/**
 * Remap chunk lineRanges after blank lines are filtered out.
 * Maps original indices to new indices in the filtered array.
 */
export function remapChunksAfterFilter(rawLines, filteredLines, chunks) {
  // Build mapping: original index → filtered index
  const indexMap = new Map();
  let filteredIdx = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const text = typeof rawLines[i] === 'string' ? rawLines[i] : rawLines[i].text;
    if (text.trim().length > 0) {
      indexMap.set(i, filteredIdx);
      filteredIdx++;
    }
  }

  return chunks.map(chunk => {
    const [origStart, origEnd] = chunk.lineRange;
    // Find first and last non-empty lines in this chunk's range
    let newStart = null;
    let newEnd = null;
    for (let i = origStart; i <= origEnd; i++) {
      if (indexMap.has(i)) {
        if (newStart === null) newStart = indexMap.get(i);
        newEnd = indexMap.get(i);
      }
    }
    if (newStart === null) return null; // Empty chunk
    return { ...chunk, lineRange: [newStart, newEnd] };
  }).filter(Boolean);
}
