// Brain Ideas, local IdeaLoom lists and the Workbench (the Ideas feed of Brain drafts) are
// separate views, addressed by the view and selected-record query parameters.
import { Lightbulb, ListOrdered } from '../../icons';
import useUrlParams from '../../../hooks/useUrlParams';
import TabPills, { tabButtonId } from '../../ui/TabPills';
import MemoryTab from './MemoryTab';
import IdeaLoomLists from '../IdeaLoomLists';
import IdeaWorkbench from '../IdeaWorkbench';

const LISTS_VIEW = 'lists';

const VIEWS = [
  { id: 'ideas', label: 'Brain ideas', icon: Lightbulb },
  { id: LISTS_VIEW, label: 'IdeaLoom lists', icon: ListOrdered },
  { id: 'workbench', label: 'Workbench', icon: Lightbulb }
];

export default function IdeasTab({ onRefresh }) {
  const [searchParams, updateParams] = useUrlParams();
  const requested = searchParams.get('view');
  const view = VIEWS.some(option => option.id === requested) ? requested : 'ideas';

  // `list` addresses an IdeaLoom list, so it clears with the view that owns it.
  // Flipping a view replaces rather than pushes — Back should leave the page,
  // not walk the user back through every pill they clicked.
  const changeView = (next) => updateParams(
    { view: next === 'ideas' ? null : next, list: null, sketch: null, draft: null, kind: null, show: null },
    { replace: true },
  );

  return (
    <div className="flex flex-col gap-3">
      <TabPills
        tabs={VIEWS}
        activeTab={view}
        onChange={changeView}
        variant="pills"
        size="sm"
        ariaLabel="Ideas views"
        controlsIdPrefix="brain-ideas"
      />
      <div id={`brain-ideas-${view}`} role="tabpanel" aria-labelledby={tabButtonId('brain-ideas', view)}>
        {view === LISTS_VIEW
          ? <IdeaLoomLists />
          : view === 'workbench' ? <IdeaWorkbench /> : <MemoryTab onRefresh={onRefresh} fixedType="ideas" />}
      </div>
    </div>
  );
}
