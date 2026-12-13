/**
 * Whether the open node runs the same kodel as the app. Until the first release the API changes without keeping the
 * old one working, and its version (`Kodel-Api`) stays `1`: an app and a node of two different releases may each
 * speak `1` and still not understand each other. So the window compares the releases themselves, the node's `build`
 * (`GET /v1/node`) with the kodel the app runs, and says which side to update. It is a hint: the node opens anyway.
 * Only the release counts, not the commit: two builds of one release from source (`0.1.0+dev`) are the same.
 */

import { compareReleases, releaseOf } from "@kodel-ai/node-client";

export { compareReleases, releaseOf };

/** What the window says about the node's kodel when it is not the app's. */
export interface BuildHint {
  /** `node`: the node runs an older kodel; `app`: the app is the older one. */
  update: "node" | "app";
  /** The node's release and the app's. */
  theirs: string;
  mine: string;
  text: string;
}

/**
 * What to tell when the node's `build` is not the release of the app's kodel (`app`, as `kodel --version` prints it);
 * `undefined` when they are the same, or when either is not known.
 */
export function buildHint(
  app: string | undefined,
  nodeBuild: string | undefined,
): BuildHint | undefined {
  if (app === undefined || nodeBuild === undefined) return undefined;
  const mine = releaseOf(app);
  const theirs = releaseOf(nodeBuild);
  if (mine === "" || theirs === "" || mine === theirs) return undefined;
  const order = compareReleases(theirs, mine);
  if (order === 0) return undefined;
  const update = order === undefined || order < 0 ? "node" : "app";
  const text =
    order === undefined
      ? `The node runs kodel ${theirs}, this app ${mine}: some screens may not work. Click to update the node.`
      : update === "node"
        ? `The node runs an older kodel (${theirs}) than this app (${mine}): some screens may not work. Click to update the node.`
        : `This app (kodel ${mine}) is older than the node (${theirs}): some screens may not work. Click to update the app.`;
  return { update, theirs, mine, text };
}
