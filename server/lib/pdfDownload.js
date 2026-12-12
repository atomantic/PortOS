/** Send an export attachment with an optional WinAnsi substitution summary in an ASCII-safe header. */

export function sendExportDownload(res, { bytes, filename, textSubstitutions, unreadableArt, shortenedText }, contentType = 'application/pdf') {
  if (textSubstitutions?.total > 0) {
    res.setHeader('X-PDF-Text-Substitutions', encodeURIComponent(JSON.stringify(textSubstitutions)));
  }
  if (unreadableArt?.length || shortenedText?.length) {
    const summarize = (items = []) => ({ total: items.length, examples: items.slice(0, 4).map((item) => item.slice(0, 80)) });
    res.setHeader('X-PDF-Print-Warnings', encodeURIComponent(JSON.stringify({
      unreadableArt: summarize(unreadableArt), shortenedText: summarize(shortenedText),
    })));
  }
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(bytes.length));
  // Alias the bytes without copying potentially large art exports.
  res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}
