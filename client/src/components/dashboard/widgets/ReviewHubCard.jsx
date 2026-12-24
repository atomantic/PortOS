// Shows the review queue and links to Review Hub from the dashboard.

import ActionQueuePreview from '../../ActionQueuePreview';

// Retain the saved review-hub widget id as an unfiltered Actions projection.
export default function ReviewHubCard() {
  return <ActionQueuePreview surface="dashboard" />;
}
