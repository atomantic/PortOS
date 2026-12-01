import MediaImage from '../MediaImage';
import portraitUrl from './call-portrait.webp';
import { avatarImageSrc } from './useAvatarLibrary';

export default function AvatarPortrait({ filename, thumbnail, alt, className }) {
  return filename
    ? <MediaImage src={avatarImageSrc(filename)} fallbackSrc={portraitUrl} thumbnail={thumbnail} alt={alt} className={className} />
    : <img src={portraitUrl} alt={alt} className={className} />;
}
