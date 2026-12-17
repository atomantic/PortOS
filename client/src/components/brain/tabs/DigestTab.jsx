import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getBrainLatestDigest,
  getBrainLatestReview,
  getBrainDigests,
  getBrainReviews,
  runBrainDigest,
  runBrainReview,
} from '../../../services/apiBrain.js';
import {Play,
  Calendar,
  ChevronDown,
  ChevronRight,
  AlertCircle,
  CheckCircle,
  Clock} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import toast from '../../ui/Toast';
import Banner from '../../ui/Banner';

import { timeAgo } from '../../../lib/formatters';

export default function DigestTab({ onRefresh }) {
  const [latestDigest, setLatestDigest] = useState(null);
  const [latestReview, setLatestReview] = useState(null);
  const [digestHistory, setDigestHistory] = useState([]);
  const [reviewHistory, setReviewHistory] = useState([]);
  const [reads, setReads] = useState({});
  const readVersions = useRef({});
  const [runningDigest, setRunningDigest] = useState(false);
  const [runningReview, setRunningReview] = useState(false);
  const [showDigestHistory, setShowDigestHistory] = useState(false);
  const [showReviewHistory, setShowReviewHistory] = useState(false);

  const loadRegion = useCallback(async (region) => {
    const version = (readVersions.current[region] || 0) + 1;
    readVersions.current[region] = version;
    setReads(previous => ({ ...previous, [region]: 'loading' }));
    const loaders = {
      digest: () => getBrainLatestDigest({ silent: true }),
      review: () => getBrainLatestReview({ silent: true }),
      digests: () => getBrainDigests(10, { silent: true }),
      reviews: () => getBrainReviews(10, { silent: true })
    };
    const setters = {
      digest: setLatestDigest,
      review: setLatestReview,
      digests: value => setDigestHistory(value.slice(1)),
      reviews: value => setReviewHistory(value.slice(1))
    };
    const [result] = await Promise.allSettled([loaders[region]()]);
    if (readVersions.current[region] !== version) return;
    if (result.status === 'fulfilled') setters[region](result.value);
    setReads(previous => ({ ...previous, [region]: result.status === 'fulfilled' ? 'ready' : 'error' }));
  }, []);

  const fetchData = useCallback(() => Promise.all(
    ['digest', 'review', 'digests', 'reviews'].map(loadRegion)
  ), [loadRegion]);

  const readFeedback = (region, label) => reads[region] === 'error' ? (
    <div role="alert" className="mb-3 text-sm text-port-warning">
      {label} unavailable. Previously loaded content may be out of date.
      <button onClick={() => loadRegion(region)} className="ml-2 underline">Retry {label.toLowerCase()}</button>
    </div>
  ) : reads[region] !== 'ready' ? <BrailleSpinner text={`Loading ${label.toLowerCase()}`} /> : null;

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleRunDigest = async () => {
    setRunningDigest(true);
    const result = await runBrainDigest(undefined, undefined, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to generate digest');
      return null;
    });
    setRunningDigest(false);

    if (result) {
      toast.success('Daily digest generated');
      fetchData();
      onRefresh?.();
    }
  };

  const handleRunReview = async () => {
    setRunningReview(true);
    const result = await runBrainReview(undefined, undefined, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to generate review');
      return null;
    });
    setRunningReview(false);

    if (result) {
      toast.success('Weekly review generated');
      fetchData();
      onRefresh?.();
    }
  };


  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      {/* Daily Digest Section */}
      <section>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Calendar className="w-5 h-5 text-port-accent" />
            <h2 className="text-lg font-semibold text-white">Daily Digest</h2>
          </div>
          <button
            onClick={handleRunDigest}
            disabled={runningDigest}
            className="flex items-center gap-2 px-3 py-1.5 bg-port-accent/20 text-port-accent rounded-lg text-sm hover:bg-port-accent/30 disabled:opacity-50"
          >
            {runningDigest ? (
              <BrailleSpinner />
            ) : (
              <Play size={14} />
            )}
            Generate Now
          </button>
        </div>

        {readFeedback('digest', 'Daily digest')}
        {latestDigest ? (
          <div className="p-4 bg-port-card border border-port-border rounded-lg">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm text-gray-500">
                Generated {timeAgo(latestDigest.generatedAt)}
              </span>
            </div>

            <p className="text-white mb-4">{latestDigest.digestText}</p>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
              {/* Top Actions */}
              <div className="p-3 bg-port-bg rounded-lg">
                <h4 className="text-xs font-medium text-port-accent mb-2 flex items-center gap-1">
                  <CheckCircle size={12} />
                  Top Actions
                </h4>
                <ul className="space-y-1">
                  {latestDigest.topActions?.map((action, i) => (
                    <li key={i} className="text-sm text-gray-300">• {action}</li>
                  ))}
                </ul>
              </div>

              {/* Stuck Thing */}
              <div className="p-3 bg-port-bg rounded-lg">
                <h4 className="text-xs font-medium text-port-warning mb-2 flex items-center gap-1">
                  <AlertCircle size={12} />
                  Stuck
                </h4>
                <p className="text-sm text-gray-300">{latestDigest.stuckThing || 'Nothing stuck'}</p>
              </div>

              {/* Small Win */}
              <div className="p-3 bg-port-bg rounded-lg">
                <h4 className="text-xs font-medium text-port-success mb-2 flex items-center gap-1">
                  <CheckCircle size={12} />
                  Small Win
                </h4>
                <p className="text-sm text-gray-300">{latestDigest.smallWin || 'Keep going!'}</p>
              </div>
            </div>
          </div>
        ) : reads.digest === 'ready' ? (
          <div className="p-8 bg-port-card border border-port-border rounded-lg text-center">
            <Calendar className="w-12 h-12 text-gray-500 mx-auto mb-3" />
            <p className="text-gray-500">No daily digest yet.</p>
            <p className="text-gray-600 text-sm mt-1">Click "Generate Now" to create your first digest.</p>
          </div>
        ) : null}

        {/* Digest History */}
        {readFeedback('digests', 'Digest history')}
        {digestHistory.length > 0 && (
          <div className="mt-3">
            <button
              type="button"
              aria-expanded={Boolean(showDigestHistory)}
              onClick={() => setShowDigestHistory(!showDigestHistory)}
              className="flex items-center gap-2 text-sm text-gray-400 hover:text-white"
            >
              {showDigestHistory ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronRight aria-hidden="true" size={14} />}
              Previous digests ({digestHistory.length})
            </button>

            {showDigestHistory && (
              <div className="mt-2 space-y-2">
                {digestHistory.map(digest => (
                  <div key={digest.id} className="p-3 bg-port-card/50 border border-port-border rounded-lg">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-gray-500">
                        {timeAgo(digest.generatedAt)}
                      </span>
                    </div>
                    <p className="text-sm text-gray-300">{digest.digestText}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Weekly Review Section */}
      <section>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Clock className="w-5 h-5 text-port-accent-2" />
            <h2 className="text-lg font-semibold text-white">Weekly Review</h2>
          </div>
          <button
            onClick={handleRunReview}
            disabled={runningReview}
            className="flex items-center gap-2 px-3 py-1.5 bg-port-accent-2/20 text-port-accent-2 rounded-lg text-sm hover:bg-port-accent-2/30 disabled:opacity-50"
          >
            {runningReview ? (
              <BrailleSpinner />
            ) : (
              <Play size={14} />
            )}
            Generate Now
          </button>
        </div>

        {readFeedback('review', 'Weekly review')}
        {latestReview ? (
          <div className="p-4 bg-port-card border border-port-border rounded-lg">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm text-gray-500">
                Generated {timeAgo(latestReview.generatedAt)}
              </span>
            </div>

            <p className="text-white mb-4">{latestReview.reviewText}</p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">
              {/* What Happened */}
              <div className="p-3 bg-port-bg rounded-lg">
                <h4 className="text-xs font-medium text-port-accent mb-2">What Happened</h4>
                <ul className="space-y-1">
                  {latestReview.whatHappened?.map((item, i) => (
                    <li key={i} className="text-sm text-gray-300">• {item}</li>
                  ))}
                </ul>
              </div>

              {/* Suggested Actions */}
              <div className="p-3 bg-port-bg rounded-lg">
                <h4 className="text-xs font-medium text-port-accent mb-2">Actions Next Week</h4>
                <ul className="space-y-1">
                  {latestReview.suggestedActionsNextWeek?.map((action, i) => (
                    <li key={i} className="text-sm text-gray-300">• {action}</li>
                  ))}
                </ul>
              </div>
            </div>

            {/* Open Loops */}
            {latestReview.biggestOpenLoops?.length > 0 && (
              <Banner tone="warning" size="md" className="mb-4">
                <h4 className="text-xs font-medium mb-2">Biggest Open Loops</h4>
                <ul className="space-y-1">
                  {latestReview.biggestOpenLoops.map((loop, i) => (
                    <li key={i} className="text-sm text-gray-300">• {loop}</li>
                  ))}
                </ul>
              </Banner>
            )}

            {/* Recurring Theme */}
            {latestReview.recurringTheme && (
              <div className="p-3 bg-port-accent-2/10 border border-port-accent-2/30 rounded-lg">
                <h4 className="text-xs font-medium text-port-accent-2 mb-1">Pattern Noticed</h4>
                <p className="text-sm text-gray-300">{latestReview.recurringTheme}</p>
              </div>
            )}
          </div>
        ) : reads.review === 'ready' ? (
          <div className="p-8 bg-port-card border border-port-border rounded-lg text-center">
            <Clock className="w-12 h-12 text-gray-500 mx-auto mb-3" />
            <p className="text-gray-500">No weekly review yet.</p>
            <p className="text-gray-600 text-sm mt-1">Click "Generate Now" to create your first review.</p>
          </div>
        ) : null}

        {/* Review History */}
        {readFeedback('reviews', 'Review history')}
        {reviewHistory.length > 0 && (
          <div className="mt-3">
            <button
              type="button"
              aria-expanded={Boolean(showReviewHistory)}
              onClick={() => setShowReviewHistory(!showReviewHistory)}
              className="flex items-center gap-2 text-sm text-gray-400 hover:text-white"
            >
              {showReviewHistory ? <ChevronDown aria-hidden="true" size={14} /> : <ChevronRight aria-hidden="true" size={14} />}
              Previous reviews ({reviewHistory.length})
            </button>

            {showReviewHistory && (
              <div className="mt-2 space-y-2">
                {reviewHistory.map(review => (
                  <div key={review.id} className="p-3 bg-port-card/50 border border-port-border rounded-lg">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-gray-500">
                        {timeAgo(review.generatedAt)}
                      </span>
                    </div>
                    <p className="text-sm text-gray-300">{review.reviewText}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
