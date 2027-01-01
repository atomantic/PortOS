import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import { ArrowLeft, Boxes, AlertTriangle, RefreshCw, Trash2, ChevronDown } from '../components/icons';
import {
  getImageTo3dModel,
  generateImageTo3dModel,
  deleteImageTo3dModel,
  cancelImageTo3dModel,
  imageTo3dAssetUrl,
  imageTo3dFullMeshUrl,
} from '../services/apiImageTo3d.js';
import useMounted from '../hooks/useMounted';
import { useModelLifecycle } from '../hooks/useModelLifecycle';
import { timeAgo } from '../lib/formatters';
import GlbViewer from '../components/media/GlbViewer';
import PageHeader from '../components/PageHeader';
import MediaImage from '../components/MediaImage';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import ImageTo3dRenderOptions from '../components/media/ImageTo3dRenderOptions';
import RigPanel from '../components/media/RigPanel';
import ArExportPanel from '../components/media/ArExportPanel';
import StopRunButton from '../components/media/StopRunButton';
import {
  fieldsFromRun, renderOptionsBody, runWantsTransparency, SUBJECT_SCALE_DEFAULT,
} from '../lib/imageTo3dRenderOptions';
import { imageTo3dStatusMeta } from '../components/media/imageTo3dStatus';
import toast from '../components/ui/Toast';
import PageSkeleton from '../components/ui/PageSkeleton';
import JobProgress from '../components/ui/JobProgress.jsx';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';
import useRecordTitle from '../hooks/useRecordTitle.js';

// Per-record detail view for an image-to-3D model (`/3d/:id`). The record
// id is the URL, so a finished mesh is a shareable, reload-safe deep link. Mounts
// the reusable GlbViewer once the render lands (status `ready` + `assetPath`),
// with a Download .glb, and offers re-render / delete. Refreshes on model events.
export default function Media3DDetail() {
  const { id } = useParams();
  // Keyed by id so every per-model state (drafts, busy locks, in-flight
  // request guards, RigPanel) is discarded on /3d/A -> /3d/B navigation.
  return <Media3DDetailContent key={id} id={id} />;
}

function Media3DDetailContent({ id }) {
  const navigate = useNavigate();
  const mountedRef = useMounted();
  const { data: record, updateData: setRecord, refetch, loading, error } = useModelLifecycle(id, getImageTo3dModel);
  const notFound = !loading && !error && !record;
  useRecordTitle(record?.name);
  useEffect(() => {
    if (error) toast.error(error.message || 'Could not refresh the model');
  }, [error]);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // The three.js graph GlbViewer has loaded, handed up so the AR panel can
  // re-serialize the very scene on screen to USDZ. `null` until the GLB parses
  // (and again when it unloads) — the export button stays disabled until then.
  const [loadedScene, setLoadedScene] = useState(null);
  // Per-run knobs, seeded from the latest run once per id (NOT on every poll
  // tick — that would clobber in-progress edits). Seed stays blank by design:
  // see fieldsFromRun.
  const [steps, setSteps] = useState('');
  const [seed, setSeed] = useState('');
  const [keyBackground, setKeyBackground] = useState(false);
  const [detail, setDetail] = useState('auto');
  const [alphaMode, setAlphaMode] = useState('');
  const [normalMap, setNormalMap] = useState(false);
  const [subjectScale, setSubjectScale] = useState(SUBJECT_SCALE_DEFAULT);
  const optionsSeededFor = useRef(null);
  const updateRecordForRoute = useCallback((next) => {
    if (!next || !mountedRef.current || String(next.id) !== id) return;
    setRecord(next);
  }, [id, mountedRef, setRecord]);

  // Seed the option fields from the latest run once per id.
  useEffect(() => {
    if (!record || String(record.id) !== id || optionsSeededFor.current === id) return;
    optionsSeededFor.current = id;
    const fields = fieldsFromRun(record.runs?.at?.(-1));
    setSteps(fields.steps);
    setSeed(fields.seed);
    setKeyBackground(fields.keyBackground);
    setDetail(fields.detail);
    setAlphaMode(fields.alphaMode);
    setNormalMap(fields.normalMap);
    setSubjectScale(fields.subjectScale);
  }, [id, record]);

  const handleRegenerate = useCallback(async () => {
    if (busy || record?.status === 'generating') return;
    setBusy(true);
    const next = await generateImageTo3dModel(
      id,
      renderOptionsBody({ steps, seed, keyBackground, detail, alphaMode, normalMap, subjectScale }),
      { silent: true },
    ).catch((err) => {
      if (mountedRef.current) toast.error(err?.message || 'Could not start the render.');
      return null;
    });
    if (mountedRef.current) {
      setBusy(false);
      if (next && String(next.id) === id) {
        setRecord(next);
        // Completion can beat the POST response; reconcile after applying it.
        refetch();
      }
    }
  }, [busy, record?.status, id, steps, seed, keyBackground, detail, alphaMode, normalMap,
    subjectScale, mountedRef, setRecord, refetch]);

  const handleDelete = useCallback(async () => {
    const ok = await deleteImageTo3dModel(id, { silent: true }).then(() => true).catch((err) => {
      if (mountedRef.current) toast.error(err?.message || 'Delete failed');
      return false;
    });
    if (ok && mountedRef.current) navigate('/3d');
  }, [id, navigate, mountedRef]);

  const recordMatchesRoute = record && String(record.id) === id;
  if (loading || (record && !recordMatchesRoute)) {
    return (
      <PageSkeleton
        label="Loading 3D model"
        headerRowClass="flex flex-wrap items-center justify-between gap-3"
        titleWidthClass="w-56"
        cards={2}
        sidebar={false}
      />
    );
  }

  if (notFound || !record) {
    return (
      <div className="mx-auto max-w-4xl py-16 text-center">
        <p className="text-sm text-port-text-muted">{error ? 'Could not load this 3D model. Return to this tab or reconnect to retry.' : 'This 3D model no longer exists.'}</p>
        <Link to="/3d" className="mt-3 inline-flex items-center gap-1.5 text-sm text-port-accent hover:underline">
          <ArrowLeft className="h-4 w-4" /> Back to 3D
        </Link>
      </div>
    );
  }

  const isGenerating = record.status === 'generating';
  const latestRun = Array.isArray(record.runs) && record.runs.length ? record.runs[record.runs.length - 1] : null;
  const waitingFor = isGenerating ? record.waitingFor || null : null;
  const percent = !waitingFor && Number.isFinite(latestRun?.percent) ? Math.round(latestRun.percent) : null;
  // Re-renders overwrite the same model.glb path. Key the fetch to the completed
  // generation so the GLTF URL cache loads the new bytes when this record is rendered
  // again, while old records without generatedAt retain their historical URL.
  // Read from the last run rather than the live form: the form is what the NEXT
  // render will use, while the mesh on screen came from the last one.
  const renderedTransparent = runWantsTransparency(record?.runs?.at?.(-1));
  const meshSrc = record.generatedAt
    ? `${record.assetPath}?v=${encodeURIComponent(record.generatedAt)}`
    : record.assetPath;

  return (
    <div className="@container/model3d">
      <PageHeader
        className="mb-4"
        leading={
          <Link to="/3d" className="inline-flex items-center gap-1.5 text-xs text-port-text-muted hover:text-port-text shrink-0">
            <ArrowLeft className="h-3.5 w-3.5" /> Back to 3D
          </Link>
        }
        icon={Boxes}
        title={record.name || 'Untitled 3D model'}
        subtitle={
          <>
            {imageTo3dStatusMeta(record.status, waitingFor).label}
            {isGenerating && percent !== null ? ` · ${percent}%` : ''}
            {Number.isInteger(latestRun?.seed) ? ` · seed ${latestRun.seed}` : ''}
            {Number.isInteger(latestRun?.steps) ? ` · ${latestRun.steps} steps` : ''}
            {latestRun?.sourceKeyed ? ' · background keyed' : ''}
            {latestRun?.sourceFramed && Number.isFinite(latestRun?.subjectScale)
              ? ` · framed at ${Math.round(latestRun.subjectScale * 100)}%`
              : ''}
            {' '}· updated {timeAgo(record.updatedAt)}
          </>
        }
        actions={
          <>
            <button
              type="button"
              onClick={handleRegenerate}
              disabled={busy || isGenerating}
              className="port-btn port-btn-secondary min-h-0 px-3 py-1.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} /> {record.status === 'ready' ? 'Re-render' : 'Retry'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="port-btn port-btn-danger min-h-0 px-3 py-1.5 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" /> Delete
            </button>
          </>
        }
      />

      {confirmingDelete && (
        <InlineConfirmRow
          className="mb-4"
          question={`Delete "${record.name || 'this model'}"?`}
          onConfirm={handleDelete}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}

      {record.error && (
        <div role="status" className="mb-4 flex items-start gap-1.5 rounded-lg border border-port-error/30 bg-port-error/10 px-3 py-2 text-sm text-port-error">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {record.status === 'ready' ? `Last attempt failed, the earlier mesh is kept: ${record.error}` : record.error}
        </div>
      )}

      {/* The model takes the width a wide page has; its source, settings and exports
          sit in a rail beside it, and below it where both would be cramped. */}
      <div className="grid grid-cols-1 items-start gap-4 @4xl/model3d:grid-cols-[minmax(0,1fr)_17rem] @7xl/model3d:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-label="Mesh" className="min-w-0">
          {record.status === 'ready' && record.assetPath ? (
            <>
              {/* The viewer is the THIRD layer that can flatten alpha, after the
                  exporter's own alpha_mode and PortOS's GLB rewrite. It has to agree
                  with the run's request, or a mesh exported as BLEND still renders
                  solid here and reads as a broken exporter. */}
              <GlbViewer
                src={meshSrc}
                downloadHref={imageTo3dAssetUrl(record.id)}
                forceOpaque={!renderedTransparent}
                onSceneLoaded={setLoadedScene}
              />
              {/* The viewer loads the decimated GLB because that is what a browser
                  can render; the decoder's full mesh is an order of magnitude
                  larger. Offer it, but say what it actually is so nobody downloads
                  several hundred MB expecting a textured model. */}
              <a
                href={imageTo3dFullMeshUrl(record.id)}
                className="mt-2 inline-block text-xs text-port-text-muted underline decoration-dotted hover:text-port-text"
              >
                Download full-resolution mesh (.obj — geometry only, no textures)
              </a>
            </>
          ) : (
            <div className="flex aspect-square max-h-[max(20rem,calc(100dvh-10rem))] w-full items-center justify-center rounded-xl border border-dashed border-port-border bg-port-bg text-center text-sm text-port-text-muted">
              {isGenerating ? (
                <span className="inline-flex flex-wrap items-center justify-center gap-2 text-port-accent">
                  <JobProgress label={waitingFor || 'Rendering…'} percent={percent} barLabel="Mesh render progress" />
                  <StopRunButton onStop={() => cancelImageTo3dModel(id, { silent: true })} />
                  <RenderPracticeOffer />
                </span>
              ) : (
                'No mesh yet — run a render to generate one.'
              )}
            </div>
          )}
        </section>

        <aside aria-label="Source and settings" className="min-w-0">
          <span className="mb-1 block text-xs text-port-text-muted">Source image</span>
          <div className="aspect-square max-w-sm overflow-hidden rounded-lg border border-port-border bg-port-bg @4xl/model3d:max-w-none">
            {record.sourceImage?.path && (
              <MediaImage src={record.sourceImage.path} alt="Source image" className="size-full object-cover" />
            )}
          </div>

          <details className="group mt-4 rounded-lg border border-port-border bg-port-card p-3">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between text-sm font-medium text-port-text">
              Re-render options
              <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden="true" />
            </summary>
            <div className="mt-3">
              <ImageTo3dRenderOptions
                stepsSupported={record.supportsRenderOptions?.steps !== false}
                detailSupported={record.supportsRenderOptions?.detail !== false}
                alphaModeSupported={record.supportsRenderOptions?.alphaMode !== false}
                steps={steps}
                onStepsChange={setSteps}
                seed={seed}
                onSeedChange={setSeed}
                keyBackground={keyBackground}
                onKeyBackgroundChange={setKeyBackground}
                detail={detail}
                onDetailChange={setDetail}
                alphaMode={alphaMode}
                onAlphaModeChange={setAlphaMode}
                normalMapSupported={record.supportsRenderOptions?.normalMap !== false}
                normalMap={normalMap}
                onNormalMapChange={setNormalMap}
                subjectScale={subjectScale}
                onSubjectScaleChange={setSubjectScale}
                sourcePreviewUrl={record.sourceImage?.path || null}
                disabled={busy || isGenerating}
              />
            </div>
          </details>

          <ArExportPanel record={record} scene={loadedScene} onRecordChange={updateRecordForRoute} />

          <RigPanel record={record} onRecordChange={updateRecordForRoute} />
        </aside>
      </div>
    </div>
  );
}
