// Note-specific inline syntax the shared renderer leaves as literal text:
// `[[target|display]]` opens a vault note, and `#tag` can filter the list.
// MarkdownOutput handles standard Markdown links and validates their URLs.
const NOTE_INLINE_RE = /(\[\[[^\]|]+(?:\|[^\]]+)?\]\]|(?<=^|\s)#[a-zA-Z][a-zA-Z0-9_/-]*)/;

export default function noteLinkify(onLinkClick, onTagClick) {
  return text => text.split(NOTE_INLINE_RE).filter(Boolean).map(seg => {
    const wiki = seg.match(/^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/);
    if (wiki) {
      const target = wiki[1].trim();
      return { ref: wiki[2]?.trim() || target, onClick: () => onLinkClick(target) };
    }
    if (seg[0] === '#') {
      return onTagClick
        ? { ref: seg, onClick: () => onTagClick(seg.slice(1)) }
        : { ref: seg, className: 'text-port-accent/70' };
    }
    return seg;
  });
}
