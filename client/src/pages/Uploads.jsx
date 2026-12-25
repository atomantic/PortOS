import { useState, useEffect, useCallback, useId } from 'react';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { Upload, Trash2, Download, FileText, Image, File, FolderOpen, RefreshCw } from '../components/icons';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import InfiniteScrollFooter from '../components/ui/InfiniteScrollFooter';
import { formatBytes, formatDateTime } from '../lib/formatters';
import { pluralize } from '../lib/textUtils';
import toast from '../components/ui/Toast';
import PageSkeleton from '../components/ui/PageSkeleton';
import FilePickerButton from '../components/ui/FilePickerButton';
import { listUploads, uploadFile, deleteUpload, deleteAllUploads, getUploadUrl } from '../services/apiMedia.js';

// File type icons based on MIME type
function getFileIcon(mimeType) {
  if (mimeType?.startsWith('image/')) return <Image size={20} className="text-purple-400" />;
  if (mimeType?.startsWith('text/') || mimeType?.includes('json') || mimeType?.includes('xml')) {
    return <FileText size={20} className="text-blue-400" />;
  }
  return <File size={20} className="text-gray-400" />;
}

// Check if file is previewable as image
function isPreviewableImage(mimeType) {
  return mimeType?.startsWith('image/') && !mimeType?.includes('svg');
}

const PAGE_SIZE = 50;

export default function Uploads() {
  const filePickerId = useId();
  const [uploads, setUploads] = useState([]);
  // Server-reported totals for the whole folder, not just the loaded pages.
  const [totals, setTotals] = useState({ count: 0, size: 0 });
  // false until a read succeeds — a failed read must never read as "0 files".
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  const [inventoryError, setInventoryError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [confirmingDeleteAll, setConfirmingDeleteAll] = useState(false);
  const [removingNames, setRemovingNames] = useState(() => new Set());
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const fetchUploads = useCallback(async () => {
    const data = await listUploads({ limit: PAGE_SIZE, offset: 0, silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    if (data) {
      setUploads(data.items);
      setTotals({ count: data.total, size: data.totalSize });
      setInventoryLoaded(true);
      setLoadMoreError(null);
    }
    setInventoryError(!data);
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchUploads();
  }, [fetchUploads]);

  // Offset is the loaded row count: in-place deletes shrink both, so the next page
  // still starts at the first unloaded server row.
  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    setLoadMoreError(null);
    const data = await listUploads({ limit: PAGE_SIZE, offset: uploads.length, silent: true }).catch(err => {
      setLoadMoreError(err);
      return null;
    });
    if (data) {
      setUploads(prev => {
        const seen = new Set(prev.map(file => file.filename));
        return [...prev, ...data.items.filter(file => !seen.has(file.filename))];
      });
      setTotals({ count: data.total, size: data.totalSize });
    }
    setLoadingMore(false);
  }, [uploads.length]);

  // Own mutations patch the list and totals in place (no refetch, no scroll reset).
  // `inventoryLoaded` stays false until a read succeeds, so a mutation against an
  // unloaded inventory refetches instead of presenting a partial list as the whole.
  const hasMore = uploads.length < totals.count;

  const handleFileUpload = async (files) => {
    if (!files || files.length === 0) return;

    setUploading(true);
    const fileArray = Array.from(files);
    const added = [];

    for (const file of fileArray) {
      const result = await uploadFile(file, file.name, { silent: true }).catch(err => {
        toast.error(`Failed to upload "${file.name}": ${err.message}`);
        return null;
      });

      if (result) {
        added.push(result);
        toast.success(`Uploaded "${file.name}"`);
      }
    }

    setUploading(false);
    if (!inventoryLoaded) return fetchUploads();
    if (added.length > 0) {
      const names = new Set(added.map(file => file.filename));
      setUploads(prev => [...added.reverse(), ...prev.filter(file => !names.has(file.filename))]);
      setTotals(prev => ({
        count: prev.count + added.length,
        size: prev.size + added.reduce((sum, file) => sum + (file.size || 0), 0),
      }));
    }
  };

  const handleDelete = async (filename) => {
    const result = await deleteUpload(filename, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });

    if (result?.success) {
      toast.success('File deleted');
      setTotals(prev => ({ count: prev.count - 1, size: prev.size - (result.size || 0) }));
      setRemovingNames(prev => new Set(prev).add(filename));
    }
  };

  const handleDeleteAll = async () => {
    if (uploads.length === 0) {
      toast.error('No files to delete');
      return;
    }

    const result = await deleteAllUploads({ silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });

    if (result?.success) {
      toast.success(`Deleted ${pluralize(result.deleted, 'file')} (${result.freedSpaceFormatted})`);
      setUploads([]);
      setTotals({ count: 0, size: 0 });
    }
    setConfirmingDeleteAll(false);
  };

  const handleDrag = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') {
      setDragActive(true);
    } else if (e.type === 'dragleave') {
      setDragActive(false);
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFileUpload(e.dataTransfer.files);
    }
  };

  if (loading) {
    return <PageSkeleton header="bar" fullHeight padded label="Loading uploads" titleWidthClass="w-44" showSubtitle cards={4} sidebar={false} />;
  }

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        icon={Upload}
        title="File Uploads"
        subtitle={inventoryLoaded
          ? `${totals.count} file${totals.count !== 1 ? 's' : ''} (${formatBytes(totals.size)})`
          : 'Upload totals unavailable'}
        actions={<>
          <button
            onClick={fetchUploads}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-2 px-3 py-2 bg-port-card border border-port-border rounded-lg text-gray-400 hover:text-white hover:border-port-accent/50 transition-colors"
            title="Refresh" aria-label="Refresh"
          >
            <RefreshCw size={16} />
          </button>
          {uploads.length > 0 && (
            confirmingDeleteAll ? (
              <ConfirmButtonPair
                prompt={`Delete all ${pluralize(uploads.length, 'file')}? This cannot be undone.`}
                confirmText="Delete all"
                confirmIcon={Trash2}
                onConfirm={handleDeleteAll}
                onCancel={() => setConfirmingDeleteAll(false)}
                ariaLabel="Confirm delete all uploads"
              />
            ) : (
              <button
                onClick={() => setConfirmingDeleteAll(true)}
                className="flex items-center gap-2 px-3 py-2 bg-port-error/20 border border-port-error/50 rounded-lg text-port-error hover:bg-port-error/30 transition-colors"
              >
                <Trash2 size={16} />
                Delete All
              </button>
            )
          )}
        </>}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 md:p-6">

      {/* Upload Zone */}
      <div
        className={`relative mb-6 p-8 border-2 border-dashed rounded-lg text-center transition-colors ${
          dragActive
            ? 'border-port-accent bg-port-accent/10'
            : 'border-port-border hover:border-port-accent/50 bg-port-card'
        }`}
        onDragEnter={handleDrag}
        onDragLeave={handleDrag}
        onDragOver={handleDrag}
        onDrop={handleDrop}
      >
        <Upload size={40} className={`mx-auto mb-4 ${dragActive ? 'text-port-accent' : 'text-gray-500'}`} />

        <p className="text-white mb-2">
          {dragActive ? 'Drop files here' : 'Drag and drop files here'}
        </p>
        <p className="text-gray-500 text-sm mb-4">or</p>
        <FilePickerButton
          id={filePickerId}
          multiple
          disabled={uploading}
          onChange={(e) => handleFileUpload(e.target.files)}
          className="inline-block px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg transition-colors"
        >
          {uploading ? 'Uploading...' : 'Browse Files'}
        </FilePickerButton>
        <p className="text-gray-500 text-xs mt-4">
          No file size limit
        </p>
      </div>

      {/* Files List */}
      {inventoryError && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-port-warning/40 bg-port-card p-4 text-sm text-port-warning">
          <div className="flex-1 min-w-0">
            {inventoryLoaded ? (
              <p>Upload inventory could not be refreshed. Showing the last loaded files; retry to check for changes.</p>
            ) : (
              <>
                <p className="font-medium">Uploads could not be loaded</p>
                <p>The upload inventory is unavailable. Check the connection and retry; your stored files have not been checked.</p>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={fetchUploads}
            className="port-btn port-btn-tint px-3 py-2 rounded-lg"
          >
            Retry upload inventory
          </button>
        </div>
      )}
      {!inventoryLoaded ? null : uploads.length === 0 ? (
        <div className="bg-port-card border border-port-border rounded-lg">
          <EmptyState
            icon={FolderOpen}
            headingLevel={2}
            title="No files uploaded yet"
            message="Drop files in the zone above or choose files from your computer."
            messageClassName="max-w-md"
            actionLabel="Select Files"
            actionDisabled={uploading}
            onAction={() => {
              const input = document.getElementById(filePickerId);
              input?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
              input?.focus();
            }}
          />
        </div>
      ) : (
        <div className="bg-port-card border border-port-border rounded-lg overflow-hidden">
          <div className="grid grid-cols-1 divide-y divide-port-border">
            {uploads.map((file) => (
              <CollapsibleListItem
                key={file.filename}
                removing={removingNames.has(file.filename)}
                spacing="0"
                onExited={() => {
                  setRemovingNames(prev => { const next = new Set(prev); next.delete(file.filename); return next; });
                  setUploads(prev => prev.filter(row => row.filename !== file.filename));
                }}
              >
              <div className="flex items-center gap-4 p-4 hover:bg-port-bg/50 transition-colors group">
                {/* Icon or Preview */}
                <div className="w-12 h-12 flex items-center justify-center bg-port-bg rounded-lg shrink-0">
                  {isPreviewableImage(file.mimeType) ? (
                    <img
                      src={getUploadUrl(file.filename)}
                      alt={file.filename}
                      loading="lazy"
                      decoding="async"
                      className="w-12 h-12 object-cover rounded-lg"
                    />
                  ) : (
                    getFileIcon(file.mimeType)
                  )}
                </div>

                {/* File Info */}
                <div className="flex-1 min-w-0">
                  <p className="text-white font-medium truncate" title={file.filename}>
                    {file.filename}
                  </p>
                  <p className="text-gray-500 text-sm">
                    {file.sizeFormatted} &middot; {file.mimeType}
                  </p>
                  <p className="text-gray-600 text-xs">
                    Uploaded {formatDateTime(file.createdAt)}
                  </p>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-2 opacity-100 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                  <a
                    href={getUploadUrl(file.filename)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-2 text-gray-500 hover:text-port-accent transition-colors"
                    title="Download / View"
                    aria-label={`Download or view ${file.filename}`}
                  >
                    <Download size={18} />
                  </a>
                  {isConfirming(file.filename) ? (
                    <ConfirmButtonPair
                      prompt="Delete?"
                      onConfirm={() => confirmDelete(() => handleDelete(file.filename))}
                      onCancel={cancelDelete}
                      ariaLabel={`Confirm delete ${file.filename}`}
                    />
                  ) : (
                    <button
                      onClick={() => requestDelete(file.filename)}
                      className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-gray-500 hover:text-port-error transition-colors"
                      title="Delete" aria-label="Delete"
                    >
                      <Trash2 size={18} />
                    </button>
                  )}
                </div>
              </div>
              </CollapsibleListItem>
            ))}
          </div>
          {(hasMore || loadMoreError) && (
            <InfiniteScrollFooter hasMore={hasMore} loading={loadingMore} error={loadMoreError} onLoadMore={loadMore} />
          )}
        </div>
      )}
      </div>
    </div>
  );
}
