import { createContext, useCallback, useContext, useState } from 'react';
import { formatCount } from '../../utils/formatters.js';

const CanvasLensWriter = createContext(null);
const CanvasLensReader = createContext(null);

export function CanvasLensReportProvider({ children }) {
  const [reports, setReports] = useState(() => new Map());
  const record = useCallback((directory, report) => {
    setReports(previous => {
      const sections = previous.get(directory);
      // Keep the two previewed documents (the selected version and the current candidate).
      const next = new Map(previous);
      next.delete(directory);
      next.set(directory, new Map(sections).set(report.sectionId, report));
      if (next.size > 2) next.delete(next.keys().next().value);
      return next;
    });
  }, []);
  return <CanvasLensWriter.Provider value={record}>
    <CanvasLensReader.Provider value={reports}>{children}</CanvasLensReader.Provider>
  </CanvasLensWriter.Provider>;
}

export function useCanvasLensReporter(directory) {
  const record = useContext(CanvasLensWriter);
  return useCallback(report => { if (directory) record?.(directory, report); }, [directory, record]);
}

const number = value => formatCount(value, { maximumFractionDigits: 2 });

function lensSettings({ bloom, bloomThreshold, chromatic, blockShift, rgbSplit }) {
  const values = [];
  if (bloom) values.push(`Bloom ${number(bloom)} (threshold ${number(bloomThreshold)})`);
  if (chromatic) {
    const angle = chromatic.mode === 'linear' ? `, ${number(chromatic.angle)}°` : '';
    values.push(`Chromatic ${chromatic.mode} ${number(chromatic.amount)} px (fringe ${number(chromatic.fringeBlur)} px${angle})`);
  }
  if (blockShift) values.push(`Block shift ${number(blockShift.amount)} px (${number(blockShift.bands)} bands, seed ${number(blockShift.seed)})`);
  if (rgbSplit) values.push(`RGB split ${number(rgbSplit)} px`);
  return values.join(' · ');
}

export function CanvasLensReports({ document, candidate }) {
  const reports = useContext(CanvasLensReader);
  const versions = [{ title: 'Selected document', document }, { title: 'Candidate', document: candidate }].flatMap(version => {
    const sections = reports?.get(version.document?.directory);
    return sections ? [{ ...version, sections: [...sections.values()].sort((a, b) => a.frame - b.frame) }] : [];
  });
  if (!versions.length) return null;
  return (
    <section className="space-y-1 text-xs text-port-text-muted" aria-label="Canvas lens settings">
      {versions.map(({ title, document, sections }) => (
        <div key={document.directory}>
          <p className="text-port-text">{title} lens settings</p>
          <ul className="space-y-1 break-words">
            {sections.map(({ sectionId, label, frame, settings }) => (
              <li key={sectionId}>{label} · frame {number(frame)} · {lensSettings(settings)}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
