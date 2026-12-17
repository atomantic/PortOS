import MediaImage from '../MediaImage.jsx';
import { takeImageUrl, takeThumbUrl } from '../../lib/musicVideoTakes.js';

export default function TakeMediaImage({ take, ...props }) {
  const src = takeThumbUrl(take);
  const original = takeImageUrl(take);
  return <MediaImage {...props} thumbnail src={src} fallbackSrc={original} assetSrc={original ?? src} />;
}
