// Leaf module so MindWorkspaceDrawers can validate the context view without pulling the lazy-loaded panel tree.
import { ClipboardList, Eye, Fingerprint } from '../icons';

export const MIND_CONTEXT_VIEWS = [
  { id: 'role', label: 'Role & playbook', icon: ClipboardList },
  { id: 'identity', label: 'Identity', icon: Fingerprint },
  { id: 'inspect', label: 'Inspect context', icon: Eye },
];
