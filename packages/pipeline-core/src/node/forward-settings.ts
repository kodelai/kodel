/**
 * How the forwarded ports of workspaces open in a browser that is not on the node's machine (TASK-TH8Q,
 * `docs/workspaces.md`, "Ports"): the `forwards:` block of the node's registry, which the person sets in the window.
 *
 * - `off`: only on the node's machine (`ws-<id>.localhost`) and through the desktop app's tunnel.
 * - `path`: under the node's own address (`/fwd/<id>/…`), as a sandboxed preview: no browser storage, relative URLs.
 * - `ports`: each forward at a port of its own from `ports` (`<host of the node>:<port>`), a full origin of its own.
 */

export const FORWARD_REMOTE_MODES = ["off", "path", "ports"] as const;
export type ForwardRemoteMode = (typeof FORWARD_REMOTE_MODES)[number];
export const DEFAULT_FORWARD_REMOTE: ForwardRemoteMode = "path";

/** The most ports a range holds: each is a listener of the node. */
export const FORWARD_PORTS_MAX = 100;
const LOWEST_PORT = 1024;

export interface ForwardPortRange {
  from: number;
  to: number;
}

/** What the `ports` text says is wrong, or `undefined` when it is a range (`4400-4419`) or one port (`4400`). */
export function forwardPortsProblem(text: string): string | undefined {
  const parsed = parseForwardPorts(text);
  return typeof parsed === "string" ? parsed : undefined;
}

/** The range a `ports` text names, or why it is not one. */
export function parseForwardPorts(text: string): ForwardPortRange | string {
  const m = /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5})\s*)?$/.exec(text);
  if (m === null) return "must be a port or a range of ports, like 4400-4419";
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (from < LOWEST_PORT || to > 65_535) return `must be within ${LOWEST_PORT}-65535`;
  if (to < from) return "must go from the lower port to the higher one";
  if (to - from + 1 > FORWARD_PORTS_MAX) return `may hold at most ${FORWARD_PORTS_MAX} ports`;
  return { from, to };
}

export interface ForwardSettings {
  /** As the file says it; absent: `DEFAULT_FORWARD_REMOTE`. */
  remote?: ForwardRemoteMode;
  /** The range of `ports`, as written. */
  ports?: string;
}

/** The mode in effect: `ports` with no range falls back to `off`, which the registry refuses to write anyway. */
export function forwardRemoteOf(forwards: ForwardSettings | undefined): ForwardRemoteMode {
  const mode = forwards?.remote ?? DEFAULT_FORWARD_REMOTE;
  if (mode === "ports" && forwards?.ports === undefined) return "off";
  return mode;
}

/** What the agent is told about a forward opened under a path, so it serves something that works there. */
export const PATH_MODE_LIMITS =
  "This node opens ports from other devices under a path, as a sandboxed preview: the page has no cookies of its own in the browser, no localStorage, IndexedDB or service worker, and a URL that starts with `/` leaves the port. Serve it with relative URLs (a build with Vite's `base: './'`, not a dev server with HMR). If the program needs browser storage or a dev server, ask the person to switch Settings → Ports to Ports.";
