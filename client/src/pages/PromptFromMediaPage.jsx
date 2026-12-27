import { useCallback, useRef, useState } from 'react';
import { ScanEye } from '../components/icons';
import PromptFromMedia from '../components/media/PromptFromMedia';
import MediaPreview from '../components/media/MediaPreview';
import { fetchMediaRecord } from '../components/media/mediaDetail.js';
import { normalizeImage, normalizeVideo } from '../components/media/normalize.js';
import { listMediaGalleryPage } from '../services/apiImageVideo.js';
import useMounted from '../hooks/useMounted';
import toast from '../components/ui/Toast';

export default function PromptFromMediaPage() {
  const [preview, setPreview] = useState(null);
  const sequence = useRef(0);
  const mounted = useMounted();

  const openSource = useCallback(async source => {
    const request = ++sequence.current;
    try {
      let record;
      if (source.sourceKind === 'image') {
        record = await fetchMediaRecord('image', source.filename);
        if (!record || record.filename !== source.filename) throw new Error('Source image unavailable');
      } else if (source.sourceKind === 'video') {
        if (source.videoId) record = await fetchMediaRecord('video', source.videoId);
        else {
          const page = await listMediaGalleryPage({ kind: 'video', filename: source.filename, limit: 2 }, { silent: true });
          const matches = page.items.filter(row => row.kind === 'video' && row.data.filename === source.filename);
          if (matches.length === 1) record = await fetchMediaRecord('video', matches[0].data.id);
        }
        if (!record || (source.videoId && record.id !== source.videoId) || (source.filename && record.filename !== source.filename)) throw new Error('Source video unavailable');
      } else return;
      if (mounted.current && request === sequence.current) {
        setPreview(source.sourceKind === 'video' ? normalizeVideo(record) : normalizeImage(record));
      }
    } catch {
      if (mounted.current && request === sequence.current) toast.error('The original source is not available in the media library.');
    }
  }, [mounted]);

  const closeSource = useCallback(item => {
    sequence.current += 1;
    setPreview(item);
  }, []);
  return (
    <div className="max-w-6xl mx-auto space-y-4">
      <div className="flex items-center gap-2">
        <ScanEye className="w-5 h-5 text-port-accent" />
        <div>
          <h2 className="text-lg font-semibold text-port-text">Prompt from media</h2>
          <p className="text-xs text-port-text-muted">Analyze an image or video and turn it into an editable generation prompt.</p>
        </div>
      </div>
      <div className="bg-port-card border border-port-border rounded-xl p-4">
        <PromptFromMedia kindDefault="both" alwaysOpen showHistory offerNativeVideo onOpenSource={openSource} />
      </div>
      {preview && <MediaPreview preview={preview} setPreview={closeSource} items={[preview]} />}
    </div>
  );
}
