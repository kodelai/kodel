/**
 * Whether the client's node is Kodel Server (`product: "server"` of `GET /v1/node`). A server serves the projects,
 * their tasks, runs and gates, and leaves out what is a node's own (its settings, plugins, sessions, managers): the
 * screens that would only meet its 404s are left out there.
 */
import type { NodeClient } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";

const asked = new WeakMap<NodeClient, Promise<boolean>>();

/** Asks the node once per client; a node that does not answer is taken for a node, not a server. */
export function isServer(api: NodeClient): Promise<boolean> {
  let answer = asked.get(api);
  if (answer === undefined) {
    answer = api.node().then(
      (n) => n?.product === "server",
      () => {
        asked.delete(api);
        return false;
      },
    );
    asked.set(api, answer);
  }
  return answer;
}

/** `undefined` until the node said. */
export function useServerNode(): boolean | undefined {
  const api = useClient();
  const [server, setServer] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void isServer(api).then((s) => live && setServer(s));
    return () => {
      live = false;
    };
  }, [api]);
  return server;
}
