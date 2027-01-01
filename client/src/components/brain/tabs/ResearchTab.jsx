// Ask a question an agent researches on the web, and read the saved cited reports.

import { Link, useNavigate, useParams } from '../../../lib/router/index.js';
import { useInstanceFeatures } from '../../../hooks/useInstanceFeatures.js';
import ResearchForm from '../research/ResearchForm.jsx';
import ResearchList from '../research/ResearchList.jsx';
import ResearchReport from '../research/ResearchReport.jsx';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';

export default function ResearchTab() {
  const { reportId } = useParams();
  const navigate = useNavigate();
  const { features, error, isFeatureEnabled } = useInstanceFeatures();
  if (!features && !error) return <StackedCardsSkeleton label="Loading research" cards={2} />;
  if (!isFeatureEnabled('brain-research')) {
    return (
      <p className="text-sm text-port-text">
        Web research is turned off. <Link to="/settings/features" className="text-port-accent hover:underline">Open Features</Link> to turn it on.
      </p>
    );
  }
  const open = (report) => navigate(`/brain/research/${report.id}`);
  if (reportId) return <ResearchReport key={reportId} reportId={reportId} onDeleted={() => navigate('/brain/research')} onRefreshed={open} />;
  return (
    <div className="max-w-4xl space-y-6">
      <ResearchForm onStarted={open} />
      <ResearchList />
    </div>
  );
}
