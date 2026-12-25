/** @jsxImportSource preact */
import { useEffect, useState } from "preact/hooks";

/** How long a refresh may go on before the window says so: a short one is not worth a flicker. */
const SHOW_AFTER_MS = 300;
/** How soon the window asks again while the node reads the tracker. */
export const REFRESH_AGAIN_MS = 1_500;

/** The node answered from what it kept and reads the tracker again: say so, and ask once more shortly. */
export function useAgainWhile(refreshing: boolean, again: () => void, answer: unknown): void {
  // `answer` is the node's last answer: each new one that still says "refreshing" arms the next ask.
  useEffect(() => {
    if (!refreshing) return;
    const t = setTimeout(again, REFRESH_AGAIN_MS);
    return () => clearTimeout(t);
  }, [refreshing, again, answer]);
}

/** "The tracker is being read": nothing while `on` is false or while it has lasted less than a moment. */
export function Refreshing(props: { on: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!props.on) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => clearTimeout(t);
  }, [props.on]);
  return shown ? (
    <span class="ws-faint ws-refreshing" role="status">
      Updating…
    </span>
  ) : null;
}
