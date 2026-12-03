/** Send an export attachment with an optional WinAnsi substitution summary in an ASCII-safe header. */

export function sendExportDownload(res, { bytes, filename, textSubstitutions }, contentType = 'application/pdf') {
  if (textSubstitutions?.total > 0) {
    res.setHeader('X-PDF-Text-Substitutions', encodeURIComponent(JSON.stringify(textSubstitutions)));
  }
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', String(bytes.length));
  // Alias the bytes without copying potentially large art exports.
  res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}
