/** Read binary export attachments, their filenames and the PDF substitution summary. */

import { createServerUnreachableError, throwApiError } from './apiCore.js';

// Plain string scan (no regex literal): the route-parity scanner's comment
// stripper mis-tracks a quote inside a regex literal. Keeps every character of a
// quoted name, including ';' and parentheses.
const filenameFromDisposition = (header, fallback) => {
  const text = header || '';
  const at = text.toLowerCase().indexOf('filename=');
  if (at < 0) return fallback;
  const rest = text.slice(at + 'filename='.length).trimStart();
  const quote = '"';
  let name;
  if (rest.startsWith(quote)) {
    const end = rest.indexOf(quote, 1);
    name = rest.slice(1, end < 0 ? undefined : end);
  } else {
    name = rest.split(';')[0].trim();
  }
  return name || fallback;
};

function readTextSubstitutions(header) {
  if (header) {
    try {
      const report = JSON.parse(decodeURIComponent(header));
      if (Number.isSafeInteger(report?.total) && report.total > 0 && Array.isArray(report.characters)
        && report.characters.every((entry) => typeof entry?.character === 'string')) return report;
    } catch {
      // An unreadable optional report must not prevent the attachment download.
    }
  }
  return { total: 0, characters: [] };
}

export async function readExportDownload(response, fallbackName) {
  const blob = await response.blob();
  const filename = filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName);
  const textSubstitutions = readTextSubstitutions(response.headers.get('X-PDF-Text-Substitutions'));
  return { blob, filename, textSubstitutions };
}

export async function fetchExportDownload(url, fallbackName) {
  const response = await fetch(url).catch(() => { throw createServerUnreachableError(); });
  if (!response.ok) await throwApiError(response);
  return readExportDownload(response, fallbackName);
}
