// Create a local preview URL for an upload and release it on replacement or unmount.

import { useEffect, useState } from 'react';

export default function useFileObjectUrl(file) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!(file instanceof File)) { setPreview(null); return undefined; }
    const nextUrl = URL.createObjectURL(file);
    setPreview({ file, url: nextUrl });
    return () => URL.revokeObjectURL(nextUrl);
  }, [file]);
  return preview && preview.file === file ? preview.url : null;
}
