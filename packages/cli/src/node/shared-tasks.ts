/**
 * One task service for a build of a project: the page's routes, the node's serve loop and the inbox ask the same
 * trackers, so they share its adapters and what those keep (the local files read, a plugin's process and its read
 * sets). A build is one scope object: the next build of the project (its config changed) opens its own.
 */
import { dirname } from "node:path";
import {
  type OpenedTasks,
  type OpenTasksOptions,
  openTaskService,
  resolveBase,
} from "@kodel-ai/local";

const opened = new WeakMap<object, Map<string, Promise<OpenedTasks>>>();

/**
 * The service of `scope` for these options, opened at its first use. Options that read another place (another state
 * base or folder) get a service of their own. A service that could not be opened is not kept: the next call tries
 * again.
 */
export function sharedTaskService(
  scope: object,
  options: OpenTasksOptions,
  open: (options: OpenTasksOptions) => Promise<OpenedTasks> = openTaskService,
): Promise<OpenedTasks> {
  let byPlace = opened.get(scope);
  if (byPlace === undefined) {
    byPlace = new Map();
    opened.set(scope, byPlace);
  }
  const key = [
    options.storeRoot,
    options.root ?? dirname(options.storeRoot),
    resolveBase(options.env),
  ].join("\0");
  const kept = byPlace.get(key);
  if (kept !== undefined) return kept;
  const opening = open(options);
  byPlace.set(key, opening);
  const places = byPlace;
  opening.catch(() => {
    if (places.get(key) === opening) places.delete(key);
  });
  return opening;
}
