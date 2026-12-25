/** @jsxImportSource preact */
/**
 * The icons of the window: Lucide's (ISC, lucide.dev), one grid and one stroke for every screen. A screen names an
 * icon by what it means here; the map below says which Lucide icon draws it. Only the icons named here are bundled.
 */
import {
  Camera,
  ChartColumn,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleArrowUp,
  CodeXml,
  Ellipsis,
  Folder,
  GitBranch,
  Globe,
  Inbox,
  ListChecks,
  type LucideIcon,
  MessageSquareMore,
  PanelRight,
  Paperclip,
  Pause,
  Pin,
  Play,
  Plug,
  Plus,
  RotateCw,
  Search,
  Server,
  Settings,
  SquareKanban,
  Workflow,
  X,
} from "lucide-preact";

const ICONS = {
  inbox: Inbox,
  route: Workflow,
  tasks: ListChecks,
  chart: ChartColumn,
  search: Search,
  more: Ellipsis,
  back: ChevronLeft,
  forward: ChevronRight,
  reload: RotateCw,
  globe: Globe,
  close: X,
  plus: Plus,
  update: CircleArrowUp,
  gear: Settings,
  folder: Folder,
  branch: GitBranch,
  code: CodeXml,
  pane: PanelRight,
  play: Play,
  pause: Pause,
  pin: Pin,
  server: Server,
  attach: Paperclip,
  camera: Camera,
  agent: MessageSquareMore,
  board: SquareKanban,
  plug: Plug,
  chevron: ChevronDown,
  updown: ChevronsUpDown,
} as const satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

/** One icon, at 1.75 of a 24 grid: a little lighter than Lucide's default, closer to the weight of the text. */
export function Icon(props: { name: IconName; size?: number }) {
  const Drawn = ICONS[props.name];
  return <Drawn size={props.size ?? 22} strokeWidth={1.75} aria-hidden="true" />;
}
