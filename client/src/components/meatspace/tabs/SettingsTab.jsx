import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect } from 'react';
import { Upload, Download, FileJson, HeartPulse, CheckCircle, AlertCircle } from '../../icons';
import { ingestAppleHealth, uploadAppleHealthXml } from '../../../services/apiHealth.js';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import BrailleSpinner from '../../BrailleSpinner';
import Banner from '../../ui/Banner';
import FilePickerButton from '../../ui/FilePickerButton';
import { formatCount } from '../../../lib/formatters';

export default function SettingsTab({ onRefresh }) {
  // JSON import state
  const [jsonImporting, setJsonImporting] = useState(false);
  const [jsonResult, setJsonResult] = useState(null);
  const [jsonError, setJsonError] = useState(null);
  const [jsonFileName, setJsonFileName] = useState(null);

  // XML import state
  const [xmlImporting, setXmlImporting] = useState(false);
  const [xmlProgress, setXmlProgress] = useState(0);
  const [xmlResult, setXmlResult] = useState(null);
  const [xmlError, setXmlError] = useState(null);
  const [xmlFileName, setXmlFileName] = useState(null);

  // Live record count only. Completion comes from the upload's own HTTP response
  // so a socket drop mid-import cannot leave the spinner stuck.
  useEffect(() => {
    const onProgress = ({ processed }) => setXmlProgress(processed);
    const stopXmlProgress = subscribeSocketEvent('health:xml:progress', onProgress);
    return () => {
      stopXmlProgress();
    };
  }, []);

  const handleJsonFileSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.name.endsWith('.json')) {
      setJsonError('Please select a .json file exported from Health Auto Export or similar app.');
      return;
    }

    setJsonFileName(file.name);
    setJsonError(null);
    setJsonResult(null);
    setJsonImporting(true);

    const reader = new FileReader();
    reader.onload = async (event) => {
      let parsed;
      try {
        parsed = JSON.parse(event.target.result);
      } catch {
        setJsonError('Invalid JSON file — could not parse contents.');
        setJsonImporting(false);
        return;
      }

      const stats = await ingestAppleHealth(parsed).catch(err => {
        setJsonError(err.message);
        return null;
      });

      if (stats) {
        setJsonResult(stats);
        onRefresh?.();
      }
      setJsonImporting(false);
    };
    reader.onerror = () => {
      setJsonError('Failed to read file');
      setJsonImporting(false);
    };
    reader.readAsText(file);
  };

  const handleXmlFileSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.name.endsWith('.xml') && !file.name.endsWith('.zip')) {
      setXmlError('Please select an .xml or .zip file from your Apple Health export.');
      return;
    }

    setXmlFileName(file.name);
    setXmlError(null);
    setXmlResult(null);
    setXmlProgress(0);
    setXmlImporting(true);

    // Owns its own error UI (xmlError) so suppress the helper's toast — per
    // AGENTS.md "custom catch ⇒ silent: true" convention.
    // The route answers only after the whole import (and any clinical records
    // in a ZIP) has finished, so the resolved body is the terminal result.
    uploadAppleHealthXml(file, { silent: true })
      .then((result) => {
        setXmlResult(result);
        setXmlImporting(false);
      })
      .catch(err => {
        setXmlError(err.message);
        setXmlImporting(false);
      });
  };

  const handleMortalLoomExport = () => {
    window.open('/api/meatspace/export/mortalloom', '_blank');
  };

  return (
    <div className="space-y-6">
      {/* MortalLoom Export */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center gap-2 mb-4">
          <Download size={18} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
            Export to MortalLoom
          </h2>
        </div>

        <p className="text-sm text-gray-400 mb-2">
          Export all MeatSpace data (goals, alcohol, nicotine, blood tests, eyes, body, epigenetics) as a MortalLoom-compatible JSON file.
        </p>
        <p className="text-xs text-gray-500 mb-4">
          Apple Health data is not included — MortalLoom reads directly from Apple Health on your device.
        </p>

        <button
          onClick={handleMortalLoomExport}
          className="flex items-center gap-2 px-4 py-2 bg-port-accent text-white rounded-lg hover:bg-port-accent/80 transition-colors"
        >
          <Download size={16} />
          Download MortalLoom Export
        </button>
      </div>

      {/* Health Auto Export JSON Import */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center gap-2 mb-4">
          <FileJson size={18} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
            Health Auto Export JSON Import
          </h2>
        </div>

        <p className="text-sm text-gray-400 mb-2">
          Import JSON files from Health Auto Export or similar apps that export Apple Health data as JSON.
        </p>
        <p className="text-xs text-gray-500 mb-4">
          Duplicate records are automatically skipped — safe to re-import the same file.
        </p>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <FilePickerButton
            accept=".json,application/json"
            onChange={handleJsonFileSelect}
            disabled={jsonImporting}
            ariaLabel="Choose JSON file to import"
            className="flex items-center gap-2 px-4 py-2 bg-port-accent text-white rounded-lg hover:bg-port-accent/80 transition-colors"
          >
            {jsonImporting ? (
              <BrailleSpinner text="Importing" />
            ) : (
              <>
                <Upload size={16} />
                Choose JSON File
              </>
            )}
          </FilePickerButton>
          {jsonFileName && !jsonImporting && !jsonResult && (
            <span className="text-sm text-gray-400 min-w-0 break-all">{jsonFileName}</span>
          )}
        </div>

        {/* Success */}
        {jsonResult && (
          <Banner tone="success" size="lg" icon={CheckCircle} title="Import successful" className="mt-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm mt-2">
              <div>
                <span className="text-gray-500">Metrics processed</span>
                <p className="text-white font-semibold">{formatCount(jsonResult.metricsProcessed)}</p>
              </div>
              <div>
                <span className="text-gray-500">Records ingested</span>
                <p className="text-white font-semibold">{formatCount(jsonResult.recordsIngested)}</p>
              </div>
              <div>
                <span className="text-gray-500">Records skipped</span>
                <p className="text-white font-semibold">{formatCount(jsonResult.recordsSkipped)}</p>
              </div>
              <div>
                <span className="text-gray-500">Days affected</span>
                <p className="text-white font-semibold">{formatCount(jsonResult.daysAffected)}</p>
              </div>
            </div>
          </Banner>
        )}

        {/* Error */}
        {jsonError && (
          <Banner tone="error" size="lg" icon={AlertCircle} align="center" className="mt-4">{jsonError}</Banner>
        )}
      </div>

      {/* Apple Health XML Import */}
      <div className="bg-port-card border border-port-border rounded-xl p-6">
        <div className="flex items-center gap-2 mb-4">
          <HeartPulse size={18} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">
            Apple Health XML Import
          </h2>
        </div>

        <p className="text-sm text-gray-400 mb-2">
          Import your Apple Health export. On your iPhone: open the <strong className="text-gray-300">Health</strong> app,
          tap your <strong className="text-gray-300">profile icon</strong> (top right),
          scroll down and tap <strong className="text-gray-300">Export All Health Data</strong>.
          Upload the ZIP directly or extract it and select export.xml.
        </p>
        <p className="text-xs text-gray-500 mb-4">
          You can upload the ZIP file as-is — the server will extract export.xml automatically.
          Large exports (500MB+) are streamed without loading into memory.
        </p>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <FilePickerButton
            accept=".xml,.zip,text/xml,application/xml,application/zip"
            onChange={handleXmlFileSelect}
            disabled={xmlImporting}
            ariaLabel="Choose XML or ZIP file to import"
            className="flex items-center gap-2 px-4 py-2 bg-port-accent text-white rounded-lg hover:bg-port-accent/80 transition-colors"
          >
            {xmlImporting ? (
              <BrailleSpinner text="Importing" />
            ) : (
              <>
                <Upload size={16} />
                Choose XML or ZIP File
              </>
            )}
          </FilePickerButton>
          {xmlFileName && !xmlImporting && !xmlResult && (
            <span className="text-sm text-gray-400 min-w-0 break-all">{xmlFileName}</span>
          )}
        </div>

        {/* Progress bar (indeterminate — total record count unknown) */}
        {xmlImporting && (
          <div className="mt-4">
            <div className="flex items-center justify-between text-xs text-gray-400 mb-1">
              <span>Processing records...</span>
              <span>{formatCount(xmlProgress)} records processed</span>
            </div>
            <ProgressBar
              label="XML import progress"
              valueText={`${formatCount(xmlProgress)} records processed; total unknown`}
              size="md"
              track="border"
            />
          </div>
        )}

        {/* Success */}
        {xmlResult && (
          <Banner tone="success" size="lg" icon={CheckCircle} title="Import successful" className="mt-4">
            <div className="grid grid-cols-2 gap-3 text-sm mt-2">
              <div>
                <span className="text-gray-500">Records imported</span>
                <p className="text-white font-semibold">{formatCount(xmlResult.records)}</p>
              </div>
              <div>
                <span className="text-gray-500">Days affected</span>
                <p className="text-white font-semibold">{formatCount(xmlResult.days)}</p>
              </div>
              {xmlResult.clinical && (
                <div>
                  <span className="text-gray-500">Clinical records</span>
                  <p className="text-white font-semibold">{formatCount(xmlResult.clinical.clinicalRecords)}</p>
                </div>
              )}
            </div>
          </Banner>
        )}

        {/* Error */}
        {xmlError && (
          <Banner tone="error" size="lg" icon={AlertCircle} align="center" className="mt-4">{xmlError}</Banner>
        )}
      </div>
    </div>
  );
}
