/**
 * Sidebar icon presentation and section ordering, separate from the Layout React refresh boundary.
 */

import { Home, Package, Cpu, Brain, Heart, Fingerprint, Sparkles, Target, CalendarDays, Settings, Zap, LayoutDashboard } from '../components/icons';
import { WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';
import { lazyNavIcon } from './navItemIcons.js';
import { PORTS } from './ports.js';

// Item icons load as a separate chunk (navItemIconMap.js); each placeholder swaps to the real
// icon once it arrives, so only the section/top-level icons ship in the cold-load bundle.
const Activity = lazyNavIcon('Activity');
const Archive = lazyNavIcon('Archive');
const AtSign = lazyNavIcon('AtSign');
const AudioLines = lazyNavIcon('AudioLines');
const AudioWaveform = lazyNavIcon('AudioWaveform');
const BarChart3 = lazyNavIcon('BarChart3');
const BookOpen = lazyNavIcon('BookOpen');
const Bot = lazyNavIcon('Bot');
const Boxes = lazyNavIcon('Boxes');
const Braces = lazyNavIcon('Braces');
const Calendar = lazyNavIcon('Calendar');
const CalendarClock = lazyNavIcon('CalendarClock');
const Camera = lazyNavIcon('Camera');
const ChartGantt = lazyNavIcon('ChartGantt');
const CheckCircle = lazyNavIcon('CheckCircle');
const Cigarette = lazyNavIcon('Cigarette');
const CircleDot = lazyNavIcon('CircleDot');
const Clapperboard = lazyNavIcon('Clapperboard');
const ClipboardList = lazyNavIcon('ClipboardList');
const Clock = lazyNavIcon('Clock');
const Code2 = lazyNavIcon('Code2');
const Compass = lazyNavIcon('Compass');
const CreditCard = lazyNavIcon('CreditCard');
const Database = lazyNavIcon('Database');
const Dices = lazyNavIcon('Dices');
const Dna = lazyNavIcon('Dna');
const Dog = lazyNavIcon('Dog');
const Download = lazyNavIcon('Download');
const Drama = lazyNavIcon('Drama');
const Eraser = lazyNavIcon('Eraser');
const Feather = lazyNavIcon('Feather');
const FileCode2 = lazyNavIcon('FileCode2');
const FileInput = lazyNavIcon('FileInput');
const FilePen = lazyNavIcon('FilePen');
const FileText = lazyNavIcon('FileText');
const Film = lazyNavIcon('Film');
const Flame = lazyNavIcon('Flame');
const FlaskConical = lazyNavIcon('FlaskConical');
const GalleryVertical = lazyNavIcon('GalleryVertical');
const Gamepad2 = lazyNavIcon('Gamepad2');
const Gauge = lazyNavIcon('Gauge');
const GitBranch = lazyNavIcon('GitBranch');
const GitCompareArrows = lazyNavIcon('GitCompareArrows');
const GitPullRequest = lazyNavIcon('GitPullRequest');
const Globe = lazyNavIcon('Globe');
const GraduationCap = lazyNavIcon('GraduationCap');
const HardDrive = lazyNavIcon('HardDrive');
const HeartPulse = lazyNavIcon('HeartPulse');
const History = lazyNavIcon('History');
const Images = lazyNavIcon('Images');
const Inbox = lazyNavIcon('Inbox');
const KeyRound = lazyNavIcon('KeyRound');
const Layers = lazyNavIcon('Layers');
const LayoutGrid = lazyNavIcon('LayoutGrid');
const LayoutPanelLeft = lazyNavIcon('LayoutPanelLeft');
const Lightbulb = lazyNavIcon('Lightbulb');
const Link2 = lazyNavIcon('Link2');
const List = lazyNavIcon('List');
const ListChecks = lazyNavIcon('ListChecks');
const ListMusic = lazyNavIcon('ListMusic');
const ListOrdered = lazyNavIcon('ListOrdered');
const ListTodo = lazyNavIcon('ListTodo');
const Lock = lazyNavIcon('Lock');
const MessageCircle = lazyNavIcon('MessageCircle');
const MessageSquare = lazyNavIcon('MessageSquare');
const Mic = lazyNavIcon('Mic');
const Mountain = lazyNavIcon('Mountain');
const Music = lazyNavIcon('Music');
const Network = lazyNavIcon('Network');
const Newspaper = lazyNavIcon('Newspaper');
const NotebookPen = lazyNavIcon('NotebookPen');
const Orbit = lazyNavIcon('Orbit');
const Palette = lazyNavIcon('Palette');
const PenLine = lazyNavIcon('PenLine');
const PersonStanding = lazyNavIcon('PersonStanding');
const Play = lazyNavIcon('Play');
const Plug = lazyNavIcon('Plug');
const Radio = lazyNavIcon('Radio');
const RadioTower = lazyNavIcon('RadioTower');
const RefreshCw = lazyNavIcon('RefreshCw');
const Rocket = lazyNavIcon('Rocket');
const Rss = lazyNavIcon('Rss');
const Scale = lazyNavIcon('Scale');
const ScrollText = lazyNavIcon('ScrollText');
const Server = lazyNavIcon('Server');
const Share2 = lazyNavIcon('Share2');
const Shield = lazyNavIcon('Shield');
const ShieldAlert = lazyNavIcon('ShieldAlert');
const ShieldCheck = lazyNavIcon('ShieldCheck');
const Sigma = lazyNavIcon('Sigma');
const Spade = lazyNavIcon('Spade');
const SquareTerminal = lazyNavIcon('SquareTerminal');
const Swords = lazyNavIcon('Swords');
const Telescope = lazyNavIcon('Telescope');
const TerminalSquare = lazyNavIcon('TerminalSquare');
const Ticket = lazyNavIcon('Ticket');
const TrendingUp = lazyNavIcon('TrendingUp');
const Upload = lazyNavIcon('Upload');
const UserRound = lazyNavIcon('UserRound');
const Users = lazyNavIcon('Users');
const Video = lazyNavIcon('Video');
const Wand2 = lazyNavIcon('Wand2');
const Waypoints = lazyNavIcon('Waypoints');
const WorkflowIcon = lazyNavIcon('Workflow');
const Wrench = lazyNavIcon('Wrench');

// NAV_COMMANDS owns the structure shared across navigation surfaces. These
// icons serve the sidebar, in-page tab bars, and saved Pinned/Recent rows.
// Every registered page tab has an icon and a pinnable sidebar row.
// Workspace landing rows do not replace their neighboring tabs.
export const NAV_PRESENTATION = {
  '/': { icon: Home, single: true },
  '/review': { icon: ClipboardList, single: true },
  '/eidoverse': { icon: Orbit, single: true },
  '/apps': { icon: Package, dynamic: 'apps' },
  '/apps/issues': { icon: CircleDot },
  '/apps/pull-requests': { icon: GitPullRequest },
  '/brain/config': { icon: Settings },
  '/brain/daily-log': { icon: NotebookPen },
  '/brain/feeds': { icon: Rss },
  '/brain/graph': { icon: Network },
  '/brain/ideas': { icon: Lightbulb },
  '/brain/import': { icon: Upload },
  '/brain/inbox': { icon: MessageSquare },
  '/brain/links': { icon: Link2 },
  '/brain/meditation': { icon: AudioLines },
  '/brain/memory': { icon: Database },
  '/brain/notes': { icon: FileText },
  '/brain/question': { icon: MessageCircle },
  '/brain/spotify': { icon: Music },
  '/brain/threads': { icon: ListTodo },
  '/brain/youtube': { icon: Video },
  '/rapid-reader': { icon: Zap },
  '/songbook': { icon: ListMusic },
  '/timeline': { icon: CalendarClock },
  '/tribe': { icon: Users },
  '/brain/trust': { icon: Shield },
  '/wiki/overview': { icon: BookOpen },
  '/wiki/browse': { icon: BookOpen },
  '/wiki/search': { icon: FileText },
  '/wiki/graph': { icon: Network },
  '/wiki/log': { icon: History },
  '/calendar/agenda': { icon: CalendarDays },
  '/calendar/config': { icon: Settings },
  '/calendar/day': { icon: Calendar },
  '/calendar/lifetime': { icon: Clock },
  '/calendar/month': { icon: CalendarDays },
  '/calendar/review': { icon: ClipboardList },
  '/calendar/sync': { icon: RefreshCw },
  '/calendar/week': { icon: CalendarDays },
  '/cos/agents': { icon: Cpu },
  '/cos/dashboard': { icon: Gauge },
  '/cos/briefing': { icon: Newspaper, end: true },
  '/cos/config': { icon: Settings },
  '/cos/briefing/digest': { icon: Calendar },
  '/feature-agents': { icon: Wand2 },
  '/cos/gsd': { icon: Compass },
  '/cos/learning': { icon: GraduationCap },
  '/cos/memory': { icon: Brain },
  '/cos/mind': { icon: MessageSquare },
  '/cos/runs/events': { icon: ScrollText },
  '/cos/runs': { icon: Play, end: true },
  '/cos/schedule': { icon: Clock, end: true },
  '/cos/jobs': { icon: Bot },
  '/cos/tasks': { icon: FileText },
  '/cos/schedule/timeline': { icon: ChartGantt },
  '/messages/config': { icon: Settings },
  '/messages/contacts': { icon: Users },
  '/messages/drafts': { icon: FilePen },
  '/messages/imessage': { icon: MessageSquare },
  '/messages/inbox': { icon: Inbox },
  '/messages/signal': { icon: MessageSquare },
  '/stacker-news': { icon: Newspaper },
  '/messages/sync': { icon: RefreshCw },
  '/x': { icon: AtSign },
  '/3d': { icon: Boxes },
  '/3d/threejs': { icon: Boxes },
  '/world-builder': { icon: Boxes },
  '/authors': { icon: FilePen },
  '/catalog': { icon: Sparkles, activePathPrefixes: ['/catalog', '/casting', '/environments', '/objects'] },
  '/catalog/voices': { icon: AudioLines },
  '/catalog/casting': { icon: Drama },
  '/catalog/environments': { icon: Mountain },
  '/catalog/objects': { icon: Package },
  '/creative-commission': { icon: CalendarClock },
  '/code-animation': { icon: FileCode2 },
  '/code-animation/run': { icon: Play },
  '/code-animation/gallery': { icon: Images },
  '/code-animation/production': { icon: Film },
  '/creative-director': { icon: Clapperboard },
  '/pipeline/editorial-checks': { icon: ListChecks },
  '/film': { icon: Film },
  '/fableloom': { icon: Waypoints },
  '/game': { icon: Gamepad2 },
  '/html-pages': { icon: GalleryVertical },
  '/html-pages/runs': { icon: List },
  '/html-pages/gallery': { icon: LayoutGrid },
  '/importer': { icon: FileInput },
  '/media': { icon: Layers },
  '/media/image': { icon: Palette },
  '/media/video': { icon: Video },
  '/media/avatar-studio': { icon: UserRound },
  '/media/runway': { icon: Clapperboard },
  '/media/gif': { icon: Film },
  '/media/prompt': { icon: FileText },
  '/media/annotate': { icon: PenLine },
  '/media/timeline': { icon: ChartGantt },
  '/media/gallery': { icon: GalleryVertical },
  '/media/history': { icon: History },
  '/media/archive': { icon: Archive },
  '/media/collections': { icon: Layers },
  '/decks': { icon: Spade },
  '/explorer': { icon: Telescope },
  '/tabletop': { icon: Dices },
  '/mood-boards': { icon: Palette },
  '/storyboards': { icon: LayoutPanelLeft },
  '/music': { icon: Mic },
  '/music/generate': { icon: Sparkles },
  '/music/daw/code': { icon: Braces },
  '/music/artists': { icon: Users },
  '/music/albums': { icon: Music },
  '/music/daw': { icon: AudioWaveform },
  '/music-video': { icon: Music, dynamic: 'musicVideos' },
  '/rounds': { icon: Music },
  '/pipeline': { icon: WorkflowIcon, dynamic: 'pipelineSeries' },
  '/sharing': { icon: Share2 },
  '/sharing/duplicates': { icon: GitCompareArrows },
  '/sharing/conflicts': { icon: ShieldAlert },
  '/sprites': { icon: PersonStanding },
  '/start-story': { icon: Rocket },
  '/story-builder': { icon: Wand2 },
  '/voices': { icon: AudioLines },
  '/universes': { icon: Globe, dynamic: 'universes' },
  '/writers-room': { icon: NotebookPen },
  '/ambient': { icon: Sparkles },
  '/browser': { icon: Globe },
  '/capabilities': { icon: Compass },
  '/devtools/runner': { icon: Code2 },
  '/data': { icon: HardDrive },
  '/devtools/dashboard': { icon: LayoutDashboard },
  '/devtools/datadog': { icon: Dog },
  '/devtools/github': { icon: GitBranch },
  '/devtools/github/inbox': { icon: Inbox },
  '/devtools/github/automations': { icon: Zap },
  '/devtools/github/audit': { icon: ClipboardList },
  '/devtools/github/repos': { icon: GitBranch },
  '/devtools/github/accounts': { icon: Users },
  '/devtools/history': { icon: History },
  '/devtools/history/operator-ledger': { icon: ClipboardList },
  '/devtools/history/process-history': { icon: History },
  '/devtools/image-clean': { icon: Eraser },
  '/instances': { icon: Network },
  '/devtools/jira': { icon: Ticket },
  '/devtools/jira/reports': { icon: FileText },
  '/loops': { icon: RefreshCw },
  '/devtools/processes': { icon: Activity },
  '/devtools/processes/agents': { icon: Bot },
  '/devtools/quota-burn': { icon: Flame },
  '/security': { icon: Camera },
  '/shell': { icon: SquareTerminal },
  // Stays lit on every System Resources tab, not only the Overview it links to.
  '/system-resources/overview': { icon: Activity, activePathPrefix: '/system-resources' },
  '/system-resources/storage': { icon: HardDrive },
  '/system-resources/queues': { icon: ListOrdered },
  '/uploads': { icon: Upload },
  '/devtools/usage': { icon: BarChart3 },
  '/devtools/video-download': { icon: Film },
  '/workspace-contexts': { icon: Layers },
  '/goals/list': { icon: Target },
  '/goals/tree': { icon: Network },
  '/meatspace/age': { icon: Clock },
  '/meatspace/alcohol': { icon: Activity },
  '/meatspace/blood': { icon: HeartPulse },
  '/meatspace/body': { icon: Scale },
  '/meatspace/health': { icon: Heart },
  '/meatspace/export': { icon: FileText },
  '/meatspace/genome': { icon: Dna },
  '/meatspace/lifestyle': { icon: ClipboardList },
  '/meatspace/nicotine': { icon: Cigarette },
  '/meatspace/overview': { icon: Activity },
  '/meatspace/settings': { icon: Settings },
  '/models/3d': { icon: Boxes },
  '/models/decision-classifiers': { icon: Scale },
  '/models/decision-classifiers/jev': { icon: Scale },
  '/models/decision-classifiers/laya-mlx': { icon: Gauge },
  '/models/decision-classifiers/embedding-head': { icon: Sigma },
  '/models/embeddings': { icon: Braces },
  '/models/fallbacks': { icon: ListOrdered },
  '/models/llms': { icon: Cpu },
  '/models/llms/abuse': { icon: ShieldAlert },
  '/models/llms-runtimes': { icon: Server },
  '/models/loras': { icon: Sparkles },
  '/models/media': { icon: HardDrive },
  '/models/comparison': { icon: GitCompareArrows },
  '/models/performance': { icon: Gauge },
  '/local-llm/playground': { icon: FlaskConical },
  '/models/status': { icon: Activity },
  '/models/subscriptions': { icon: CreditCard },
  '/settings/ai-assignments': { icon: Bot },
  '/settings/api-access': { icon: Globe },
  '/api-reference/catalog': { icon: Braces },
  '/api-reference/rest': { icon: Braces },
  '/api-reference/events': { icon: RadioTower },
  '/api-reference/tools': { icon: Bot },
  '/settings/autofixer': { icon: Wrench },
  '/settings/backup': { icon: Download },
  '/settings/credentials': { icon: KeyRound },
  '/models/code-reviewers': { icon: ShieldCheck },
  '/settings/database': { icon: Database },
  '/settings/features': { icon: ListChecks },
  '/settings/general': { icon: Settings },
  '/settings/house-rules': { icon: ScrollText },
  '/settings/mortalloom': { icon: Activity },
  '/settings/orchestration': { icon: Cpu },
  '/prompts': { icon: FileText },
  '/ai/presets': { icon: Bot },
  '/ai/harnesses': { icon: TerminalSquare },
  '/ai/services': { icon: Plug },
  '/settings/security': { icon: Lock },
  '/settings/sharing': { icon: Share2 },
  '/settings/software': { icon: Package },
  '/settings/telegram': { icon: MessageSquare },
  '/settings/voice': { icon: Mic },
  '/digital-twin/accounts': { icon: Globe },
  '/digital-twin/appearance': { icon: Camera },
  '/ask': { icon: MessageCircle },
  '/digital-twin/autobiography': { icon: PenLine },
  '/digital-twin/avatar-bio': { icon: UserRound },
  '/character': { icon: Swords },
  '/digital-twin/documents': { icon: FileText },
  '/digital-twin/enrich': { icon: Sparkles },
  '/digital-twin/export': { icon: Download },
  '/digital-twin/goals': { icon: Target },
  '/digital-twin/identity': { icon: Fingerprint },
  '/digital-twin/import': { icon: Upload },
  '/insights/overview': { icon: Lightbulb },
  '/insights/genome-health': { icon: Dna },
  '/insights/cross-domain': { icon: Network },
  '/insights/goal-scorecard': { icon: Target },
  '/insights/portos-metrics': { icon: Gauge },
  '/digital-twin/interview': { icon: MessageSquare },
  '/digital-twin/legacy': { icon: Package },
  '/digital-twin/overview': { icon: Heart },
  '/digital-twin/personality': { icon: Brain },
  '/digital-twin/personas': { icon: Drama },
  '/privacy/overview': { icon: Shield },
  '/privacy/vault': { icon: Lock },
  '/privacy/organizations': { icon: Users },
  '/privacy/changes': { icon: History },
  '/privacy/brokers': { icon: ShieldCheck },
  '/digital-twin/taste': { icon: Palette },
  '/digital-twin/test': { icon: CheckCircle },
  '/digital-twin/time-capsule': { icon: Archive },
  '/digital-twin/voice': { icon: Mic },
  '/post/config': { icon: Settings },
  '/post/explore': { icon: Compass },
  '/post/history': { icon: History },
  '/post/launcher': { icon: Play },
  '/post/learn': { icon: GraduationCap },
  '/post/memory': { icon: Brain },
  '/post/morse': { icon: Radio },
  '/post/plan': { icon: ListChecks },
  '/post/progress': { icon: TrendingUp },
  '/post/rhetoric': { icon: Feather },
  '/post/wordplay': { icon: MessageCircle },
};

// Keyed by the workspace's first URL segment. POST's launcher owns its drill
// navigation even though the POST commands do not declare a tab group.
export const SIDEBAR_WORKSPACES = {
  brain: { to: '/brain/inbox', label: 'Brain' },
  calendar: { to: '/calendar/agenda', label: 'Calendar' },
  cos: { to: '/cos/dashboard', label: WORKSPACES.chiefOfStaff.label },
  goals: { to: '/goals/list', label: 'Goals' },
  'digital-twin': { to: '/digital-twin/overview', label: 'Digital Twin' },
  meatspace: { to: '/meatspace/overview', label: WORKSPACES.health.label },
  messages: { to: '/messages/inbox', label: 'Messages' },
  post: { to: '/post/launcher', label: WORKSPACES.brainTraining.label },
};

// These rows have no PortOS route, so a NAV_COMMANDS entry would be dishonest.
// Keep them visibly marked as local-only instead of smuggling structural route
// data back into the presentation map. The sidebar and section dashboards both list them.
export const LOCAL_SECTION_ROWS = {
  'Dev Tools': [
    { href: `//:${PORTS.AUTOFIXER_UI}`, label: 'Autofixer', icon: Wrench, external: true, dynamicHost: true, localOnly: true, navGroup: 'Developer' },
  ],
};

// A local row's `//:port` href targets the host the page was loaded from (Tailscale, not localhost).
export const localRowHref = (row) => (row.dynamicHost
  ? `${window.location.protocol}//${window.location.hostname}${row.href.replace('//', '')}`
  : row.href);

export const SECTIONS_BEFORE_GOALS = [
  'Brain', 'Calendar', 'Chief of Staff', 'Comms', 'Create', 'Dev Tools',
];
export const SECTIONS_AFTER_GOALS = ['Health', 'Models', 'Settings'];
export const SECTIONS_BELOW_MORE = ['Identity', WORKSPACES.brainTraining.label];
