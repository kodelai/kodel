/**
 * A project of the node as its analyzer reads it (TASK-JVAR): the Backlog by the board's rule, from what the project's
 * page reads (its tasks, its runs) and the node's queue, and a task as the agent will read it.
 */
import { relative } from "node:path";
import { projectHome } from "@kodel-ai/local";
import { backlogRows } from "@kodel-ai/pipeline-core/analysis";
import type { NodeWebProject } from "../web/node-web";
import type { AnalyzerProject, BacklogTask } from "./analyzer";
import type { NodeProjectView } from "./daemon";

/** A run in one of these keeps its task out of the Backlog, as on the board. */
const AT_WORK = new Set(["running", "waiting", "failed", "unreadable"]);

export function analyzerProjectOf(input: {
  view: NodeProjectView;
  web: NodeWebProject;
  base: string;
  environment: Record<string, string | undefined>;
}): AnalyzerProject {
  const { view, web, base, environment } = input;
  let folder: Promise<string> | undefined;
  return {
    id: view.id,
    root: view.path,
    redact: web.redact,
    folder: () => {
      folder ??= projectHome(view.path, environment)
        .then((home) => relative(base, home.folder).split("\\").join("/"))
        .catch((error: unknown) => {
          folder = undefined;
          throw error;
        });
      return folder;
    },
    async backlog(): Promise<BacklogTask[] | undefined> {
      if (web.api.tasks === undefined) return undefined;
      const load = await (web.api.tasksNow ?? web.api.tasks)();
      if (load.status !== "ready") return undefined;
      const sessions = await web.api.sessions().catch(() => undefined);
      if (sessions === undefined) return undefined;
      const working = new Set(
        sessions.sessions.flatMap((s) =>
          s.taskKey !== undefined && AT_WORK.has(s.status) ? [s.taskKey] : [],
        ),
      );
      return backlogRows(load.rows, working, view.autostart).map((row) => ({
        key: row.key,
        ...(row.changedAt === undefined ? {} : { changedAt: row.changedAt }),
      }));
    },
    async task(key) {
      if (web.api.task === undefined) return undefined;
      // Past the windows' cache: the analyzer reads cards the windows did not open, and must not push theirs out.
      const slot = await (web.api.taskNow ?? web.api.task)(key);
      if (slot.status !== "ready") return undefined;
      const card = slot.card;
      return {
        key: card.key,
        title: card.title,
        ...(card.body === undefined ? {} : { body: card.body }),
        ...(card.priority === undefined ? {} : { priority: card.priority }),
        ...(card.parent === undefined ? {} : { parent: card.parent }),
        ...(card.updatedAt === undefined ? {} : { updatedAt: card.updatedAt }),
      };
    },
  };
}
