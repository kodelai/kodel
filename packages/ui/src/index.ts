/**
 * The screens of a Kodel node (Preact), shared by the web UI a node serves, the desktop app and a page of another
 * host of `/v1` (Kodel Server). An entry gives them a node client and a platform through `ClientContext` and
 * `PlatformContext`; `web.tsx` is the web UI's, `embed.tsx` has the screens another page mounts on their own.
 */
export { App, type AppProps } from "./app";
export { ClientContext, PlatformContext, useClient, usePlatform } from "./context";
export { mountScreen, RunScreen } from "./embed";
export { Icon, type IconName } from "./icons";
export {
  type NodeKind,
  type NodeMenu,
  type NodeRow,
  type NodeRowState,
  type Platform,
  type VoiceSocket,
  WEB_PLATFORM,
} from "./platform";
export { FILE_WINDOW_EVENT, type FileWindowDetail } from "./task-feed";
export {
  drawnTheme,
  initTheme,
  nextTheme,
  setTheme,
  type Theme,
  ThemeButton,
  useTheme,
} from "./theme";
export { type UsageHost, usage, useDialog, useUsage } from "./usage";
export { UsageFirstRun } from "./usage-ui";
export type { MicHelp } from "./voice-model";
