import { useMemo } from 'react';
import { Link, useParams } from '../lib/router/index.js';
import useRecordTitle from '../hooks/useRecordTitle.js';
import { previewDocument } from '../lib/htmlPreviewDoc.js';
import useSavedHtmlPage, { pageTitle } from '../components/htmlPages/useSavedHtmlPage.js';

/** A chromeless PortOS tab, not a navigation to raw generated HTML. */
export default function HtmlPageLaunch() {
  const { runId, page: pageNumber } = useParams();
  const index = /^[1-9]\d*$/.test(pageNumber ?? '') ? Number(pageNumber) - 1 : -1;
  const { page, status } = useSavedHtmlPage(runId, index);
  const html = page?.html;
  const srcDoc = useMemo(() => html ? previewDocument(html) : '', [html]);
  const resolvedTitle = pageTitle(html);
  useRecordTitle(resolvedTitle);
  const title = resolvedTitle || 'HTML page';
  return (
    <main id="main-content">
      <h1 className="sr-only">{title}</h1>
      {srcDoc ? (
        <iframe
          title={title}
          sandbox="allow-scripts"
          allow="autoplay; fullscreen"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="fixed inset-0 block h-dvh w-full border-0 bg-white"
        />
      ) : (
        <div className="space-y-3 p-6 text-sm text-gray-300">
          <p role="status">{status}</p>
          <Link to="/html-pages/gallery" className="text-port-accent">Back to gallery</Link>
        </div>
      )}
    </main>
  );
}
