import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { RefreshCw, ShieldCheck, Upload } from '../icons';
import MediaCard from '../media/MediaCard';
import FavoritesFilterChip from '../media/FavoritesFilterChip';
import BatchVerificationBar from '../media/BatchVerificationBar';
import FilePickerButton from '../ui/FilePickerButton';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import useBatchImageVerification from '../../hooks/useBatchImageVerification';
import { DEFAULT_VERIFICATION_PROFILE } from '../../lib/imageVerificationProfiles';
import { UPLOAD_IMAGE_ACCEPT, validateImageFile } from '../../lib/fileUpload';
import { uploadGalleryImage } from '../../services/apiImageVideo';

export default function ImageGenGallerySections({ gallery, cards }) {
  const {
    galleryError, refreshGallery, galleryTotal, favoritesOnly, visibleGallery,
    visibleGalleryItems, hiddenTotal, showHidden, setShowHidden, hiddenGalleryItems,
    hiddenError, hasMoreHidden, hiddenLoading, loadMoreHidden,
  } = gallery;
  const {
    setPreview, handleRemix, handleSendToImage, handleSendToVideo, handleSendTo3d,
    handleDelete, handleCancelPendingDelete, pendingPeerNames, handleToggleHidden, getCardProps, toggleGalleryStar,
  } = cards;

  const hiddenId = useId();
  const mounted = useMounted();
  const [uploading, setUploading] = useState(false);
  const [verifyMode, setVerifyMode] = useState(false);
  const [verifyProfile, setVerifyProfile] = useState(DEFAULT_VERIFICATION_PROFILE);
  const verification = useBatchImageVerification({
    onSettled: () => {
      setVerifyMode(false);
      refreshGallery();
    },
  });
  const { selected: selectedVerify, setSelected: setSelectedVerify, toggle: toggleSelectVerify } = verification;

  const handleCancelVerify = () => {
    verification.cancel();
    setVerifyMode(false);
  };

  const recentItems = visibleGalleryItems.slice(0, 5);

  const handleSelectAll = () => {
    setSelectedVerify(recentItems.map((it) => it.filename).filter(Boolean));
  };

  const handleClearSelection = () => {
    setSelectedVerify([]);
  };

  const handleUploadToGallery = async (event) => {
    const picked = Array.from(event.target.files || []);
    if (!picked.length || uploading) return;
    setUploading(true);
    let uploadedCount = 0;
    let lastError = null;
    for (const file of picked) {
      const invalid = validateImageFile(file);
      if (invalid) { lastError = invalid; continue; }
      const saved = await uploadGalleryImage(file, { silent: true, keepAnimation: true }).catch((err) => {
        lastError = err?.message || 'Upload failed';
        return null;
      });
      if (!mounted.current) return;
      if (saved?.filename) uploadedCount += 1;
    }
    if (!mounted.current) return;
    setUploading(false);
    if (uploadedCount > 0) {
      refreshGallery?.();
      toast.success(uploadedCount === 1 ? 'Uploaded image to gallery' : `Uploaded ${uploadedCount} images to gallery`);
    }
    if (lastError) toast.error(lastError);
  };

  return (
    <>
      {galleryError && <button type="button" onClick={refreshGallery} className="text-port-accent min-h-[44px]">Gallery could not be loaded. Retry</button>}
      {(galleryTotal > 0 || favoritesOnly) && (
        <div className="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-xs font-medium text-gray-400 uppercase tracking-wide">Recent renders ({Math.min(visibleGallery.length, 5)} of {galleryTotal})</h2>
            <div className="flex items-center gap-2">
              <FilePickerButton
                multiple
                accept={UPLOAD_IMAGE_ACCEPT}
                disabled={uploading}
                onChange={handleUploadToGallery}
                title="Upload images to your gallery"
                className="flex items-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-400 hover:text-white hover:bg-port-border/50 disabled:opacity-50"
              >
                {uploading
                  ? <><RefreshCw className="w-3.5 h-3.5 animate-spin" /><span>Uploading…</span></>
                  : <><Upload className="w-3.5 h-3.5" /><span>Upload</span></>}
              </FilePickerButton>
              <button
                type="button"
                aria-pressed={verifyMode}
                onClick={verifyMode ? handleCancelVerify : () => setVerifyMode(true)}
                title={verifyMode ? 'Cancel verification' : 'Select recent renders to verify anatomy and quality'}
                className={`flex items-center gap-1 px-2 py-1 text-xs rounded border transition-colors ${
                  verifyMode
                    ? 'bg-port-accent text-port-on-accent border-port-accent'
                    : 'border-port-border text-gray-400 hover:text-white hover:bg-port-border/50'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Verify</span>
              </button>
              <FavoritesFilterChip active={favoritesOnly} onToggle={() => gallery.setFavoritesOnly((v) => !v)} />
              {galleryTotal > 5 && <Link to="/media/history" className="text-xs text-port-accent hover:underline">View all →</Link>}
            </div>
          </div>

          {verifyMode && (
            <BatchVerificationBar
              selectedCount={selectedVerify.length}
              totalImages={recentItems.length}
              onSelectAll={handleSelectAll}
              onClearSelection={handleClearSelection}
              onRunBatchVerify={verification.run}
              isVerifying={verification.verifying}
              progress={verification.progress}
              onCancel={handleCancelVerify}
              selectedProfile={verifyProfile}
              onProfileChange={setVerifyProfile}
            />
          )}

          {visibleGallery.length === 0 ? (
            <div className="text-xs text-gray-500 py-3">{favoritesOnly ? 'No favorited images yet.' : 'No recent images.'}</div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
              {recentItems.map((item) => {
                const isSelected = selectedVerify.includes(item.filename);
                const idx = selectedVerify.indexOf(item.filename);
                return (
                  <MediaCard
                    key={item.key}
                    item={item}
                    onPreview={verifyMode ? undefined : setPreview}
                    onClick={verifyMode ? () => toggleSelectVerify(item.filename) : undefined}
                    selected={isSelected}
                    selectionLabel={isSelected ? String(idx + 1) : null}
                    hideActions={verifyMode}
                    onRemix={!verifyMode ? handleRemix : undefined}
                    onSendToImage={!verifyMode ? handleSendToImage : undefined}
                    onSendToVideo={!verifyMode ? handleSendToVideo : undefined}
                    onSendTo3d={!verifyMode ? handleSendTo3d : undefined}
                    onDelete={!verifyMode ? handleDelete : undefined}
                    onCancelPendingDelete={!verifyMode ? handleCancelPendingDelete : undefined}
                    pendingPeerName={item.pendingDelete?.peerId ? pendingPeerNames?.[item.pendingDelete.peerId] : null}
                    onToggleHidden={!verifyMode ? handleToggleHidden : undefined}
                    {...getCardProps(item.key)}
                    onToggleStar={!verifyMode ? toggleGalleryStar : undefined}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
      {hiddenTotal > 0 && (
        <div className="bg-port-card border border-port-border rounded-xl p-4 space-y-2">
          <button type="button" onClick={() => setShowHidden((s) => !s)} aria-expanded={showHidden} aria-controls={hiddenId} className="min-h-[44px] pointer-fine:sm:min-h-0 rounded border border-port-border px-2 py-1 hover:bg-port-border/50 flex items-center justify-between w-full text-xs font-medium text-gray-400 uppercase tracking-wide hover:text-white">
            <span>{showHidden ? 'Hide' : 'Show'} hidden ({hiddenTotal})</span>
            <span aria-hidden="true" className="text-xs text-gray-500">{showHidden ? '▾' : '▸'}</span>
          </button>
          <div id={hiddenId} hidden={!showHidden}>
            {showHidden && (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                {hiddenGalleryItems.map((item) => (
                  <MediaCard key={item.key} item={item} onPreview={setPreview} onRemix={handleRemix} onSendToImage={handleSendToImage} onSendToVideo={handleSendToVideo} onSendTo3d={handleSendTo3d} onDelete={handleDelete} onCancelPendingDelete={handleCancelPendingDelete} pendingPeerName={item.pendingDelete?.peerId ? pendingPeerNames?.[item.pendingDelete.peerId] : null} onToggleHidden={handleToggleHidden} {...getCardProps(item.key)} onToggleStar={toggleGalleryStar} />
                ))}
              </div>
            )}
            {showHidden && hiddenError && <button type="button" onClick={refreshGallery} className="inline-flex items-center rounded border border-port-border px-2 py-1 hover:bg-port-border/50 min-h-[44px] pointer-fine:sm:min-h-0 mt-2 text-port-accent">Retry hidden images</button>}
            {showHidden && !hiddenError && (hasMoreHidden || hiddenLoading) && (
              <button type="button" disabled={hiddenLoading} onClick={loadMoreHidden} className="inline-flex items-center rounded border border-port-border px-2 py-1 hover:bg-port-border/50 min-h-[44px] pointer-fine:sm:min-h-0 mt-2 text-port-accent disabled:opacity-50">
                {hiddenLoading ? 'Loading…' : 'Show more hidden'}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
