/**
 * Pipeline prose-export routes (#2181) — download a prose series as a compiled
 * manuscript (Markdown), an ePub, or a print-interior PDF. Each artifact is
 * assembled on demand and streamed straight to the response — no on-disk
 * artifact, so a re-export always reflects the freshest manuscript. All three
 * 409 (ERR_NO_PROSE) when no issue has drafted prose yet.
 */

import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import {
  buildManuscriptFile,
  buildEpub,
  buildProsePdf,
} from '../../services/pipeline/proseExport.js';
import { sendExportDownload } from '../../lib/pdfDownload.js';
import { mapServiceError } from './shared.js';

const router = Router();

// Compiled manuscript — Markdown with front matter, volume breaks, chapter headings.
router.get('/series/:id/export/manuscript.md', asyncHandler(async (req, res) => {
  const { text, filename } = await buildManuscriptFile(req.params.id)
    .catch((err) => { throw mapServiceError(err); });
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(text);
}));

// ePub — OCF container (XHTML chapters + OPF manifest + cover), packaged in-repo.
router.get('/series/:id/export/book.epub', asyncHandler(async (req, res) => {
  const { bytes, filename } = await buildEpub(req.params.id)
    .catch((err) => { throw mapServiceError(err); });
  sendExportDownload(res, { bytes, filename }, 'application/epub+zip');
}));

// Print-interior PDF — trade-format interior (trim size, margins, running heads).
router.get('/series/:id/export/interior.pdf', asyncHandler(async (req, res) => {
  const result = await buildProsePdf(req.params.id)
    .catch((err) => { throw mapServiceError(err); });
  sendExportDownload(res, result);
}));

export default router;
