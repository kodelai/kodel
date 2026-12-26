/** @jsxImportSource preact */
/**
 * Screens a page of another host mounts on its own (`docs/packages.md`): the page is not the one `kodel daemon` serves,
 * so a screen here owns no route, no title and no remembered project. The page gives the client of its `/v1` host and
 * its platform through `ClientContext` and `PlatformContext`, as every entry does, and the box the screen fills.
 */
import type { NodeClient } from "@kodel-ai/node-client";
import { type ComponentChildren, render } from "preact";
import { ClientContext, PlatformContext } from "./context";
import { useNodeData } from "./node-data";
import type { Platform } from "./platform";
import { TaskFeedScreen } from "./task-feed";
import { Toast } from "./ui";

/**
 * One run of one project as a person follows it: the feed of its steps, and the gate, the question or the pause that
 * waits for them, with what the host lets this person do there (`/v1/projects/{id}/me`).
 */
export function RunScreen(props: { project: string; runId: string }) {
  const data = useNodeData({ project: props.project });
  const { me } = data;
  let body: ComponentChildren;
  if (me === null) body = <p class="ws-faint ws-pad">Not signed in.</p>;
  else if (data.noProject) body = <p class="ws-faint ws-pad">No such project.</p>;
  else if (data.unreachable) body = <p class="ws-faint ws-pad">Cannot reach the server.</p>;
  else if (me === undefined || data.project !== props.project)
    body = <p class="ws-faint ws-pad">Opening…</p>;
  else body = <TaskFeedScreen project={props.project} runId={props.runId} data={{ ...data, me }} />;
  return (
    <div class="ws-hosted" data-kodel-run={props.runId}>
      <main class="ws-center" aria-label="Run">
        {body}
      </main>
      {data.toast ? <Toast text={data.toast.text} ok={data.toast.ok} /> : null}
    </div>
  );
}

/**
 * Mounts `screen` into `element` with the page's client and platform, for a page that does not render Preact itself.
 * Returns the unmount.
 */
export function mountScreen(
  element: Element,
  screen: ComponentChildren,
  host: { client: NodeClient; platform?: Platform },
): () => void {
  render(
    <ClientContext.Provider value={host.client}>
      <PlatformContext.Provider value={host.platform ?? {}}>{screen}</PlatformContext.Provider>
    </ClientContext.Provider>,
    element,
  );
  return () => render(null, element);
}
