/**
 * The forwarded ports of a project's workspaces as the window reads and acts on them (TASK-WS, `docs/workspaces.md`,
 * "Ports"): a link to open one, closing, sharing and taking a share back are the person's, like `kodel port`. Where a
 * link opens is the node's to say (`forward-exposure.ts`): this only checks the forward is the project's and makes the
 * token.
 */
import { realpathSync } from "node:fs";
import {
  closeForward,
  type ForwardRecord,
  forwardOpening,
  forwardView,
  listForwards,
  makeLoginToken,
  readForward,
  readWorkspaceRecord,
  shareForward,
  unshareForward,
} from "@kodel-ai/local";
import type { ForwardItemView } from "@kodel-ai/node-client";
import { rememberedAddress, webDir } from "./command";
import type { ForwardPlace, ForwardPlacer, ForwardVia } from "./forward-exposure";
import { forwardOrigin, LOGIN_PATH } from "./forwards";

export interface WebForwards {
  list(): Promise<ForwardItemView[]>;
  /**
   * A one-time link (a minute) that opens it, where `place` says (the node's exposure; without one, on the node's
   * machine at its local address, else behind the desktop's tunnel). `local` says it opens as it is in the browser
   * that asked; else only its path is good, behind a tunnel to the node.
   */
  link(
    id: string,
    place?: ForwardPlacer,
  ): Promise<{ url: string; local: boolean; via: ForwardVia }>;
  close(id: string): Promise<ForwardItemView>;
  /** A link for anyone, good until `unshare`; the same link again while it is shared. */
  share(id: string, place?: ForwardPlacer): Promise<{ url: string; via: ForwardVia }>;
  unshare(id: string): Promise<ForwardItemView>;
}

export class ForwardRefusal extends Error {
  constructor(
    readonly why: "not_found" | "not_here" | "no_free_port",
    message: string,
  ) {
    super(message);
  }
}

/** Where a link opens when the node gave no exposure: as before TASK-TH8Q, its local address or the tunnel. */
function placeOnTheMachine(base: string, share: boolean): ForwardPlacer {
  return async (id) => {
    const address = await rememberedAddress(webDir(base));
    const at =
      address === undefined || new URL(address).protocol !== "http:"
        ? undefined
        : forwardOrigin(address, id);
    if (at === undefined && share) {
      throw new ForwardRefusal(
        "not_here",
        "A forwarded port opens on the machine of the node, at its local address.",
      );
    }
    return (token): ForwardPlace => {
      const q = `?${token.kind === "login" ? "t" : "s"}=${token.value}`;
      return at === undefined
        ? { url: `http://ws-${id}.localhost${LOGIN_PATH}${q}`, local: false, via: "tunnel" }
        : { url: `${at}${LOGIN_PATH}${q}`, local: true, via: "host" };
    };
  };
}

export function webForwards(root: string, base: string): WebForwards {
  const project = (() => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  })();
  // A workspace record that cannot be read is no proof the port is this project's: leave it out, so one damaged
  // record does not take down the list of every forward.
  const ours = (f: ForwardRecord) => {
    try {
      return readWorkspaceRecord(base, f.workspace)?.project === project;
    } catch {
      return false;
    }
  };
  const one = (id: string): ForwardRecord => {
    const found = readForward(base, id);
    if (found === undefined || !ours(found)) {
      throw new ForwardRefusal("not_found", "There is no such forwarded port in this project.");
    }
    return found;
  };
  return {
    list: async () =>
      listForwards(base)
        .filter(ours)
        .map((f) => {
          const { url } = forwardOpening(base, f.id);
          return { ...forwardView(f), ...(url === undefined ? {} : { opener: url }) };
        }),
    link: async (id, place) => {
      one(id);
      const at = await (place ?? placeOnTheMachine(base, false))(id);
      const token = await makeLoginToken(base, id);
      if (token === undefined) throw new ForwardRefusal("not_found", "This port is not open.");
      return at({ kind: "login", value: token });
    },
    close: async (id) => {
      one(id);
      const done = await closeForward(base, id);
      if (done === undefined) throw new ForwardRefusal("not_found", "This port is gone.");
      return forwardView(done);
    },
    share: async (id, place) => {
      one(id);
      const at = await (place ?? placeOnTheMachine(base, true))(id);
      const token = await shareForward(base, id);
      if (token === undefined) throw new ForwardRefusal("not_found", "This port is not open.");
      const { url, via } = at({ kind: "share", value: token });
      return { url, via };
    },
    unshare: async (id) => {
      one(id);
      const done = await unshareForward(base, id);
      if (done === undefined) throw new ForwardRefusal("not_found", "This port is gone.");
      return forwardView(done);
    },
  };
}
