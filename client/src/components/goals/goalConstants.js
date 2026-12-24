import {
  Target, Lightbulb, Users, Heart, DollarSign, Flame,
  Brain, HeartPulse, PenLine, Globe, Clapperboard, BookOpen, Package, Share2, ListTree, BrainCircuit,
  Music, Film, Mic, Palette,
} from '../icons';

// Canonical goals routes. Which goal is open lives in the URL, never in local state
// (see client/src/AGENTS.md), so a specific goal is shareable, bookmarkable, and
// linkable from other surfaces — e.g. the Character sheet's Life Goals card.
export const GOALS_LIST_PATH = '/goals/list';
export const GOALS_TREE_PATH = '/goals/tree';
export const goalDetailPath = (goalId) => `${GOALS_LIST_PATH}/${encodeURIComponent(goalId)}`;
// Opens the list with its new-goal form already open, so other surfaces (the Digital
// Twin's Goals tab) can offer "add goal" without carrying their own editor.
export const NEW_GOAL_PARAM = 'new';
export const GOALS_NEW_PATH = `${GOALS_LIST_PATH}?${NEW_GOAL_PARAM}=1`;
export const goalTreeDetailPath = (goalId) => `${GOALS_TREE_PATH}/${encodeURIComponent(goalId)}`;

// Feature-area icon NAME (goalFeatureMap keeps names so it stays React-free) to its lucide component.
export const GOAL_AREA_ICONS = {
  Brain, HeartPulse, PenLine, Globe, Clapperboard, Users,
  BookOpen, Package, Share2, ListTree, BrainCircuit, Target, Music, Film, Mic, Palette,
};

export const CATEGORY_CONFIG = {
  creative: { label: 'Creative', icon: Lightbulb, color: 'text-purple-400', bg: 'bg-purple-500/20', hex: '#a855f7' },
  family: { label: 'Family', icon: Users, color: 'text-pink-400', bg: 'bg-pink-500/20', hex: '#ec4899' },
  health: { label: 'Health', icon: Heart, color: 'text-green-400', bg: 'bg-green-500/20', hex: '#22c55e' },
  financial: { label: 'Financial', icon: DollarSign, color: 'text-yellow-400', bg: 'bg-yellow-500/20', hex: '#eab308' },
  legacy: { label: 'Legacy', icon: Flame, color: 'text-orange-400', bg: 'bg-orange-500/20', hex: '#f97316' },
  mastery: { label: 'Mastery', icon: Target, color: 'text-blue-400', bg: 'bg-blue-500/20', hex: '#3b82f6' }
};

export const HORIZON_OPTIONS = [
  { value: '1-year', label: '1 Year' },
  { value: '3-year', label: '3 Years' },
  { value: '5-year', label: '5 Years' },
  { value: '10-year', label: '10 Years' },
  { value: '20-year', label: '20 Years' },
  { value: 'lifetime', label: 'Lifetime' }
];

export const GOAL_TYPE_CONFIG = {
  apex: { label: 'Apex', color: 'text-amber-400', bg: 'bg-amber-500/20', description: 'North-star purpose' },
  'sub-apex': { label: 'Sub-Apex', color: 'text-purple-400', bg: 'bg-purple-500/20', description: 'Major life pillar' },
  standard: { label: 'Standard', color: 'text-gray-400', bg: 'bg-gray-500/20', description: 'Regular goal' }
};

export const GOAL_TYPE_OPTIONS = Object.entries(GOAL_TYPE_CONFIG).map(([value, cfg]) => ({ value, label: cfg.label }));

const GOAL_STATUS_LABELS = { completed: 'Completed', paused: 'Paused', abandoned: 'Abandoned' };

/** What to call a goal that is not active; null for an active one, or one without a status. */
export const restingGoalLabel = ({ status }) => (!status || status === 'active' ? null : GOAL_STATUS_LABELS[status] ?? status);

/** The day a completed or abandoned goal was closed; undefined for one closed before PortOS kept it. */
export const goalClosedOn = ({ status, completedDate, abandonedDate }) => ({ completed: completedDate, abandoned: abandonedDate }[status]) || undefined;

export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 50;

export const DEFAULT_NEW_GOAL = { title: '', description: '', horizon: '5-year', category: 'mastery', parentId: null };

export const CHECK_IN_STATUS_CONFIG = {
  'on-track': { color: 'text-green-400', bg: 'bg-green-500/20', label: 'On Track' },
  'behind': { color: 'text-yellow-400', bg: 'bg-yellow-500/20', label: 'Behind' },
  'at-risk': { color: 'text-red-400', bg: 'bg-red-500/20', label: 'At Risk' }
};

export const CHECK_IN_DOT_COLORS = { 'on-track': 'bg-green-500', 'behind': 'bg-yellow-500', 'at-risk': 'bg-red-500' };

// Shared priority pill styling for todos and milestone tasks.
export const PRIORITY_BADGE = {
  high: 'bg-red-500/20 text-red-400',
  medium: 'bg-yellow-500/20 text-yellow-400',
  low: 'bg-gray-700 text-gray-500'
};
