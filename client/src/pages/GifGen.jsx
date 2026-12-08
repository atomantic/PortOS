import { useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import GalleryVideoPicker from '../components/videoGen/GalleryVideoPicker.jsx';
import VideoGifExport from '../components/media/VideoGifExport.jsx';

export default function GifGen() {
  const [picking, setPicking] = useState(false);
  const { videoId } = useParams();
  const navigate = useNavigate();
  return <div className="mx-auto max-w-2xl space-y-4">
    <h2 className="text-lg font-semibold text-port-text">Animated GIF</h2>
    <section className="space-y-2 rounded-lg border border-port-border bg-port-card p-4">
      <h3 className="font-medium text-port-text">Start from a prompt</h3>
      <p className="text-sm text-port-text-muted">Ask Codex or another code provider for a short, seamless loop in Code Animation. After frame-exact export, use Make a GIF under the rendered video.</p>
      <Link to="/code-animation/run?gif=1" className="text-sm text-port-accent underline">Create a Code Animation</Link>
    </section>
    <section className="space-y-2 rounded-lg border border-port-border bg-port-card p-4">
      <h3 className="font-medium text-port-text">Start from a clip</h3>
      <button type="button" onClick={() => setPicking(true)} className="rounded border border-port-border px-3 py-1.5 text-sm text-port-accent">
        {videoId ? 'Choose another clip' : 'Pick a video or upload one'}
      </button>
      {videoId && <VideoGifExport key={videoId} videoId={videoId} initiallyOpen />}
    </section>
    <GalleryVideoPicker open={picking} allowUpload uploadToGallery onClose={() => setPicking(false)} onSelect={(item) => { if (item?.id) navigate(`/media/gif/${encodeURIComponent(item.id)}`); }} />
  </div>;
}
