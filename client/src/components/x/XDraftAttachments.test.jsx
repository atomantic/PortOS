import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import XDraftAttachments, { attachmentsEqual, toAttachmentRefs } from './XDraftAttachments';
import { copyToClipboard } from '../../lib/clipboard.js';
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));
import ActionQueueRow from '../review/ActionQueueRow';
import ActionDetailDrawer from '../review/ActionDetailDrawer';
import { MemoryRouter } from '../../lib/router/index.js';

const imageAttachment = {
  kind: 'image',
  ref: 'hero.png',
  mediaKey: 'image:hero.png',
  filename: 'hero.png',
  mimeType: 'image/png',
  mediaUrl: '/data/images/hero.png',
  previewUrl: '/data/image-thumbnails/hero.webp',
  thumbnailUrl: '/data/image-thumbnails/hero.webp',
  width: 1280,
  height: 720,
  durationSec: null,
  fileSizeBytes: 24576,
  missing: false,
};

const videoAttachment = {
  kind: 'video',
  ref: 'vid-cut-1',
  mediaKey: 'video:vid-cut-1',
  filename: 'launch-cut.mp4',
  mimeType: 'video/mp4',
  mediaUrl: '/data/videos/launch-cut.mp4',
  previewUrl: '/data/video-thumbnails/launch-cut.jpg',
  thumbnailUrl: '/data/video-thumbnails/launch-cut.jpg',
  width: 1920,
  height: 1080,
  durationSec: 12.5,
  fileSizeBytes: 1_500_000,
  missing: false,
};

describe('XDraftAttachments', () => {
  it('renders image thumbnails and playable video previews with filename, type, dimensions, and duration', () => {
    const { rerender } = render(<XDraftAttachments attachments={[imageAttachment]} />);
    expect(screen.getByRole('img', { name: 'hero.png' })).toHaveAttribute('src', '/data/image-thumbnails/hero.webp');
    expect(screen.getByText('hero.png')).toBeInTheDocument();
    expect(screen.getByText(/Image · PNG · 1280×720/)).toBeInTheDocument();

    rerender(<XDraftAttachments attachments={[videoAttachment]} />);
    const video = screen.getByLabelText('Video preview: launch-cut.mp4');
    expect(video.tagName).toBe('VIDEO');
    expect(video).toHaveAttribute('src', '/data/videos/launch-cut.mp4');
    expect(video).toHaveAttribute('poster', '/data/video-thumbnails/launch-cut.jpg');
    expect(screen.getByText('launch-cut.mp4')).toBeInTheDocument();
    expect(screen.getByText(/Video · MP4 · 1920×1080 · 12\.5s/)).toBeInTheDocument();
  });

  it('keeps image alt text with the attachment during reorder/edit and exposes manual copying', async () => {
    const user = userEvent.setup();
    const withAlt = { ...imageAttachment, altText: 'Two people on a hill.' };
    expect(toAttachmentRefs([withAlt])).toEqual([{ kind: 'image', ref: 'hero.png', altText: 'Two people on a hill.' }]);
    expect(attachmentsEqual([withAlt], [imageAttachment])).toBe(false);
    const onAltTextChange = vi.fn();
    const { rerender } = render(<XDraftAttachments attachments={[withAlt]} editable onAltTextChange={onAltTextChange} />);
    expect(screen.getByRole('img', { name: withAlt.altText })).toBeInTheDocument();
    expect(screen.getByLabelText('Alt text for hero.png')).toHaveValue(withAlt.altText);
    await user.type(screen.getByLabelText('Alt text for hero.png'), '!');
    expect(onAltTextChange).toHaveBeenCalledWith(0, `${withAlt.altText}!`);
    rerender(<XDraftAttachments attachments={[withAlt]} state="approved" showHandoffAccess />);
    await user.click(screen.getByRole('button', { name: 'Copy alt text' }));
    expect(copyToClipboard).toHaveBeenCalledWith(withAlt.altText, 'Alt text copied');
  });

  it('shows missing-file recovery controls in edit and read-only states', async () => {
    const user = userEvent.setup();
    const onReplace = vi.fn();
    const onRemove = vi.fn();
    const onStartEdit = vi.fn();
    const missing = { ...imageAttachment, mediaUrl: null, previewUrl: null, missing: true };

    const { rerender } = render(
      <XDraftAttachments attachments={[missing]} editable onReplace={onReplace} onRemove={onRemove} />,
    );
    expect(screen.getByText('Missing local file')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Replace hero.png' }));
    expect(onReplace).toHaveBeenCalledWith(0, 'image');
    await user.click(screen.getByRole('button', { name: 'Remove hero.png' }));
    expect(onRemove).toHaveBeenCalledWith(0);

    rerender(<XDraftAttachments attachments={[missing]} state="draft" onStartEdit={onStartEdit} />);
    await user.click(screen.getByRole('button', { name: /Edit draft to replace or remove/ }));
    expect(onStartEdit).toHaveBeenCalledTimes(1);

    rerender(<XDraftAttachments attachments={[missing]} state="pending_review" />);
    expect(screen.getByText(/Reject this draft so the author can replace or remove the missing file/)).toBeInTheDocument();
  });

  it('surfaces explicit manual media instructions and file links for approved handoff', () => {
    render(<XDraftAttachments attachments={[videoAttachment]} state="approved" showHandoffAccess />);
    expect(screen.getByText(/X compose opens with your approved text only/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Download file/ })).toHaveAttribute('href', '/data/videos/launch-cut.mp4');
    expect(screen.getByRole('link', { name: /Open file/ })).toHaveAttribute('href', '/data/videos/launch-cut.mp4');
  });

  it('renders the same X draft media in Review Hub rows and detail drawers', () => {
    const item = {
      id: 'x:draft-1',
      source: 'x',
      sourceLabel: 'X drafts',
      title: 'X draft awaiting review',
      summary: 'Launch teaser copy',
      drillTo: '/x/acct-1/drafts',
      meta: { account: 'Personal X', attachmentCount: 1 },
      xDraft: { body: 'Launch teaser copy', attachments: [videoAttachment] },
    };

    const { rerender } = render(<ActionQueueRow item={item} onSelect={vi.fn()} onDrill={vi.fn()} />);
    expect(screen.getByText('1 attachment')).toBeInTheDocument();
    expect(screen.getByLabelText('Video preview: launch-cut.mp4')).toBeInTheDocument();

    rerender(<MemoryRouter><ActionDetailDrawer item={item} onClose={vi.fn()} onDrill={vi.fn()} /></MemoryRouter>);
    expect(screen.getByLabelText('Video preview: launch-cut.mp4')).toBeInTheDocument();
    expect(screen.getByText(/Video · MP4 · 1920×1080 · 12\.5s/)).toBeInTheDocument();
  });
});
