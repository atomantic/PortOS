import { Fragment } from 'react';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import MediaCard from './MediaCard';
import MediaGalleryTile from './MediaGalleryTile';
import MediaHistoryGrid from './MediaHistoryGrid';
import { PromptFromMediaModal } from './PromptFromMedia';

/**
 * The media grid shared by Media History, Gallery and a collection: a windowed grid of cards (or
 * gallery tiles), loading the next `useGalleryPage` window on scroll.
 *
 * `selecting` swaps every action for the page's selection click (`itemProps(item).onClick`).
 * `itemProps(item)` supplies per-card selection state and may override `pendingPeerName`;
 * `renderOverlay(item)` draws page-specific chrome over the card (each cell is positioned).
 * `actions` is `useMediaLibraryActions()`. `reveal` (`{ key }`) scrolls to a card and focuses it.
 */
export default function MediaLibraryGrid({
  items, page, actions, galleryView = false, density, selecting = false, autoLoad = true,
  onPreview, getCardProps, onToggleStar, itemProps, renderOverlay, reveal,
}) {
  const live = selecting ? {} : actions.cardActions;
  return <>
    <MediaHistoryGrid
      items={items}
      gridClassName={galleryView ? density.gridClassName : undefined}
      gap={galleryView ? density.gap : undefined}
      estimateExtra={galleryView ? 0 : undefined}
      reveal={reveal}
    >
      {(item) => {
        const peerId = item.pendingDelete?.peerId;
        const props = {
          item,
          onPreview: selecting ? undefined : onPreview,
          pendingPeerName: peerId ? actions.pendingPeerNames[peerId] : null,
          ...itemProps?.(item),
        };
        const annotation = getCardProps(item.key);
        const star = selecting ? undefined : onToggleStar;
        return <Fragment key={item.key}>
          {galleryView
            ? <MediaGalleryTile {...props} starred={annotation.starred} onToggleStar={star} onCancelPendingDelete={live.onCancelPendingDelete} />
            : <MediaCard {...props} {...live} {...annotation} hideActions={selecting} onToggleStar={star} />}
          {renderOverlay?.(item)}
        </Fragment>;
      }}
    </MediaHistoryGrid>
    {actions.promptAnalysisModal?.open && <PromptFromMediaModal {...actions.promptAnalysisModal} />}
    {/* Count server rows: a collection's peer-hosted stubs are not part of the total. */}
    <InfiniteScrollFooter hasMore={page.hasMore} loading={page.loading} error={page.error}
      onLoadMore={page.error ? page.retry : page.loadMore} autoLoad={autoLoad}
      label={`Show more (${page.total - page.items.length} remaining)`} />
  </>;
}
