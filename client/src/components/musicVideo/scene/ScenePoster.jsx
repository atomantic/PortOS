import MediaImage from '../../MediaImage.jsx';
import { useState } from 'react';
import { Image as ImageIcon } from '../../icons';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';

/**
 * A scene's picture on the board: its frame, else its clip's poster, else (or
 * when the poster is missing) a placeholder icon. `src` overrides the picture
 * (Plan shows the storyboard panel). `className` sizes both.
 */
export default function ScenePoster({ scene, scenes = null, src, className = '', iconSize = 22 }) {
  const picture = src ?? scenePosterSrc(scene, scenes);
  const [failed, setFailed] = useState(null);
  if (picture && failed !== picture) return <MediaImage thumbnail src={picture} alt="" loading="lazy" onError={() => setFailed(picture)} className={`object-cover ${className}`} />;
  return <span className={`flex items-center justify-center bg-port-bg text-port-text-muted ${className}`}><ImageIcon size={iconSize} aria-hidden="true" /></span>;
}
