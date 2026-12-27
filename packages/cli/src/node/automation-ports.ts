/**
 * What the automations of the node stand on (`docs/automations.md`): the same start of a session a person's window
 * makes, a worker through its project and a manager through the node's managers, and the records those sessions keep.
 */
import { listSettingsProposals, listSkillProposals, readAgentLimits } from "@kodel-ai/local";
import type {
  HostQueue,
  SessionAdapter,
  SessionEvent,
  SessionListEntry,
} from "@kodel-ai/pipeline-core";
import type { AutomationRef, AutomationRun } from "@kodel-ai/pipeline-core/automations";
import { liveHandSessions } from "../host-limits";
import type { ManagerService } from "../manager-service";
import type { NodeWebProject } from "../web/node-web";
import type { AutomationPorts, SessionLook, StartedSession } from "./automations";
import type { NodeProjectView } from "./daemon";

export interface AutomationPortsInput {
  base: string;
  environment: Record<string, string | undefined>;
  projects(): NodeProjectView[];
  web(id: string): NodeWebProject | undefined;
  /** The sessions of the project at `root`. */
  sessionsOf(root: string): SessionAdapter;
  managers(): { service: ManagerService; sessions: SessionAdapter } | undefined;
  queue: HostQueue;
  /** The mode of the sandbox agents run in now. */
  sandboxMode(): string | undefined;
  /** The plugins proposed on the node that wait for the person. */
  pluginProposals?(): Promise<string[]>;
}

/** The events a start is judged by: the words of a long session are not kept in the node's memory. */
const KEPT = new Set([
  "session.started",
  "session.model",
  "turn.started",
  "turn.completed",
  "error",
  "message.person",
]);

const isLive = (entry: SessionListEntry): boolean =>
  entry.problem === undefined &&
  (entry.status.state === "starting" ||
    entry.status.state === "running" ||
    entry.status.childAlive === true);

export function automationPorts(input: AutomationPortsInput): AutomationPorts {
  /** The project a run names; an id given to another project since is not it. */
  const projectOf = (run: AutomationRun): NodeProjectView | undefined => {
    const { project } = run;
    if (project === undefined) return undefined;
    return input
      .projects()
      .find((p) => p.id === project.id && (project.uuid === undefined || p.uuid === project.uuid));
  };
  const adapterOf = (run: AutomationRun): SessionAdapter | undefined => {
    if (run.as === "manager") return input.managers()?.sessions;
    const view = projectOf(run);
    return view === undefined ? undefined : input.sessionsOf(view.path);
  };

  const skillProblem = (
    answer: { skills: { agent_name: string; version: string; with_person?: true }[] },
    run: AutomationRun,
  ): { problem?: string; skill_hash?: string } => {
    const skill = answer.skills.find(
      (s) => s.agent_name === run.skill && s.with_person === undefined,
    );
    return skill === undefined
      ? { problem: `There is no skill /${run.skill} for a ${run.as}.` }
      : { skill_hash: skill.version };
  };

  const modelProblem = async (
    engine: string | undefined,
    model: string | undefined,
  ): Promise<string | undefined> => {
    if (engine === undefined || model === undefined) return undefined;
    const known = (await input.managers()?.service.engines())?.find((e) => e.name === engine);
    // A list nobody has read yet says nothing: the engine itself refuses the model then.
    if (known?.models === undefined || known.models.length === 0) return undefined;
    return known.models.some((m) => m.id === model)
      ? undefined
      : `${engine} does not list the model ${model} any more.`;
  };

  const kept = new Map<string, { at: number | undefined; live: boolean; events: SessionEvent[] }>();
  const eventsOf = async (
    adapter: SessionAdapter,
    entry: SessionListEntry,
  ): Promise<SessionEvent[]> => {
    const known = kept.get(entry.id);
    const at = entry.status.lastOutputAt;
    const live = isLive(entry);
    if (known !== undefined && at !== undefined && known.at === at && known.live === live) {
      return known.events;
    }
    const events = ((await adapter.feed?.(entry.id, 0)) ?? []).filter((e) => KEPT.has(e.type));
    kept.set(entry.id, { at, live, events });
    if (kept.size > 200) kept.delete(kept.keys().next().value as string);
    return events;
  };

  /** Every session of a start, oldest first: the first one and those that continued it. */
  const chainOf = async (
    adapter: SessionAdapter,
    ref: AutomationRef,
    name?: string,
  ): Promise<SessionListEntry[]> =>
    (await adapter.list(name === undefined ? undefined : { name }))
      .filter((e) => e.agent?.automation?.id === ref.id && e.agent.automation.start === ref.start)
      .sort((a, b) => (a.id < b.id ? -1 : 1));

  const startedOf = (entry: SessionListEntry): StartedSession => ({
    id: entry.id,
    name: entry.name ?? "",
    engine: entry.agent?.engine ?? "",
    ...(entry.worker === undefined ? {} : { branch: entry.worker.branch }),
  });

  return {
    async check(run) {
      if (run.project !== undefined) {
        const view = projectOf(run);
        if (view === undefined)
          return { problem: `The project ${run.project.id} is not on this node.` };
        if (view.state !== "active" && view.state !== "idle") {
          return {
            problem: view.reason ?? `The project ${view.id} is not open.`,
            // Off with no reason: the node began a moment ago and has not come to it.
            ...(view.state === "off" && view.reason === undefined
              ? { opening: true as const }
              : {}),
          };
        }
      }
      const model = await modelProblem(run.engine, run.model);
      if (model !== undefined) return { problem: model };
      if (run.as === "manager") {
        const managers = input.managers()?.service;
        if (managers === undefined) return { problem: "This node runs no managers." };
        const engines = await managers.engines();
        const engine = engines.find((e) =>
          run.engine === undefined ? e.default === true : e.name === run.engine,
        );
        if (engine === undefined) return { problem: "No engine is ready for a manager." };
        if (!engine.ready) return { problem: engine.why ?? `${engine.name} is not ready.` };
        if (engine.needs_model === true && run.model === undefined) {
          return { problem: `${engine.name} needs a model named.` };
        }
        if (run.skill === undefined) return {};
        if (managers.skills === undefined) return { problem: "This node reads no skills." };
        return skillProblem(await managers.skills(), run);
      }
      const api = input.web(run.project?.id ?? "")?.api;
      if (api?.workers === undefined) return { problem: "The project starts no sessions." };
      const engines = await api.workers.engines();
      if (!engines.ok) return { problem: engines.reason };
      const engine = engines.engines.find((e) =>
        run.engine === undefined ? e.default === true : e.name === run.engine,
      );
      if (engine === undefined) {
        return {
          problem:
            run.engine === undefined
              ? "No engine is ready on this node."
              : `${run.engine} starts no sessions in this project.`,
        };
      }
      if (!engine.ready) return { problem: engine.why ?? `${engine.name} is not ready.` };
      if (engine.needs_confirm === true) {
        return {
          problem: `The settings of ${engine.name} in the engines block are not the committed ones: commit them.`,
        };
      }
      if (run.skill === undefined) return {};
      if (api.skills === undefined) return { problem: "The project reads no skills." };
      return skillProblem(await api.skills.list("worker"), run);
    },

    held(run) {
      const views = run.project === undefined ? input.projects() : [projectOf(run)];
      if (views.some((v) => v?.autostart?.node_paused !== undefined)) return "The node is paused.";
      if (run.project !== undefined && views[0]?.autostart?.paused !== undefined) {
        return "The project is paused.";
      }
      return undefined;
    },

    async room(run) {
      // A manager works in no project: it takes no place of the queue, as a conversation of the person's takes none.
      if (run.as === "manager") return true;
      const view = projectOf(run);
      if (view === undefined) return true;
      const { limits, problem } = await readAgentLimits(view.path, input.environment);
      if (problem !== undefined) return true;
      const sessions = liveHandSessions(await input.sessionsOf(view.path).list());
      return input.queue.roomFor(view.id, sessions, limits.max);
    },

    async start({ name, run, text, ref }) {
      if (run.as === "manager") {
        const managers = input.managers()?.service;
        if (managers === undefined) return { ok: false, reason: "This node runs no managers." };
        const view = await managers.start({
          text,
          automation: ref,
          ...(run.engine === undefined ? {} : { engine: run.engine }),
          ...(run.model === undefined ? {} : { model: run.model }),
          ...(run.effort === undefined ? {} : { effort: run.effort }),
        });
        return {
          ok: true,
          session: { id: view.id, name: view.name, engine: view.engine ?? run.engine ?? "" },
        };
      }
      const project = run.project?.id ?? "";
      const workers = input.web(project)?.api.workers;
      if (workers === undefined) return { ok: false, reason: "The project starts no sessions." };
      const asked = {
        text,
        title: name,
        branch: "own" as const,
        automation: ref,
        startedBy: { by: "person" as const, via: "automation" as const },
        ...(run.engine === undefined ? {} : { engine: run.engine }),
        ...(run.model === undefined ? {} : { model: run.model }),
        ...(run.effort === undefined ? {} : { effort: run.effort }),
      };
      const checked = await workers.check(asked);
      if (!checked.ok) return { ok: false, reason: checked.message };
      // Nobody is there to confirm settings that are not the committed ones.
      if (checked.diffs.length > 0) {
        return {
          ok: false,
          reason: `The settings of ${checked.engine} in the engines block are not the committed ones: commit them.`,
        };
      }
      const made = await workers.start(asked, checked);
      if (!made.ok) return { ok: false, reason: made.message };
      input.queue.claim(project);
      return {
        ok: true,
        session: {
          id: made.worker.id,
          name: made.worker.name,
          engine: made.worker.engine ?? checked.engine,
          branch: made.worker.branch,
        },
      };
    },

    async find(run, ref) {
      const adapter = adapterOf(run);
      if (adapter === undefined) throw new Error("its project is not open");
      const first = (await chainOf(adapter, ref))[0];
      return first === undefined ? undefined : startedOf(first);
    },

    async look(start): Promise<SessionLook | undefined> {
      const adapter = adapterOf(start.run);
      if (start.session === undefined) return undefined;
      if (adapter === undefined) return { live: true, stopped: false, events: [], unknown: true };
      const ref = { id: start.automation, start: start.id };
      const chain = await chainOf(adapter, ref, start.session.name);
      const last = chain[chain.length - 1];
      if (last === undefined) return undefined;
      const events: SessionEvent[] = [];
      for (const entry of chain) events.push(...(await eventsOf(adapter, entry)));
      return { live: isLive(last), stopped: last.status.stoppedBy === "person", events };
    },

    async tell(start, text) {
      const adapter = adapterOf(start.run);
      if (adapter?.send === undefined || start.session === undefined) return false;
      const chain = await chainOf(
        adapter,
        { id: start.automation, start: start.id },
        start.session.name,
      );
      const last = chain[chain.length - 1];
      if (last === undefined || !isLive(last)) return false;
      return (await adapter.send(last.id, text, { host: true })).bytes > 0;
    },

    async stop(start) {
      const adapter = adapterOf(start.run);
      if (adapter === undefined || start.session === undefined) return;
      const ref = { id: start.automation, start: start.id };
      for (const entry of await chainOf(adapter, ref, start.session.name)) {
        if (isLive(entry)) await adapter.stop(entry.id, { by: "finish" });
      }
    },

    async changes(start) {
      if (start.run.as !== "worker" || start.session === undefined) return undefined;
      const workspaces = input.web(start.run.project?.id ?? "")?.api.workspaces;
      if (workspaces === undefined) return undefined;
      const place = await workspaces.place(`session:${start.session.name.replace(/^kx-/, "")}`);
      const sum = { files: 0, added: 0, removed: 0 };
      for (const repo of place.repos) {
        // A file nobody added to git is in no diff, and still a change it left.
        sum.files += Math.max(repo.changes?.files ?? 0, repo.uncommitted);
        sum.added += repo.changes?.added ?? 0;
        sum.removed += repo.changes?.removed ?? 0;
      }
      return sum;
    },

    async states(created) {
      const lists = new Map<string, Promise<ReadonlySet<string>>>();
      const waits = async (
        kind: string,
        read: () => Promise<string[]>,
      ): Promise<ReadonlySet<string>> => {
        const known = lists.get(kind) ?? read().then((ids) => new Set(ids));
        lists.set(kind, known);
        return known;
      };
      const proposal = async (kind: string, id: string, read: () => Promise<string[]>) =>
        (await waits(kind, read)).has(id) ? "waits" : "decided";
      return Promise.all(
        created.map(async (c): Promise<string | undefined> => {
          try {
            const api = c.project === undefined ? undefined : input.web(c.project)?.api;
            switch (c.kind) {
              case "task": {
                const slot = await api?.task?.(c.id);
                return slot?.status === "ready" ? slot.card.status : undefined;
              }
              case "run":
                return (await api?.sessions())?.sessions.find((s) => s.id === c.id)?.status;
              case "pipeline": {
                const pipelines = api?.pipelines;
                if (pipelines === undefined) return undefined;
                return await proposal(`pipeline ${c.project}`, c.id, async () =>
                  (await pipelines.proposals()).flatMap((p) => [p.id, p.name]),
                );
              }
              case "skill":
                return await proposal("skill", c.id, async () =>
                  (await listSkillProposals(input.base)).map((p) => p.id),
                );
              case "settings":
                return await proposal("settings", c.id, async () =>
                  (await listSettingsProposals(input.base)).map((p) => p.id),
                );
              case "plugin": {
                const read = input.pluginProposals;
                return read === undefined ? undefined : await proposal("plugin", c.id, read);
              }
            }
          } catch {
            return undefined;
          }
        }),
      );
    },

    noSandbox: () => input.sandboxMode() === "none",

    serves: (run) => run.project === undefined || projectOf(run) !== undefined,

    project: (id) => {
      const view = input.projects().find((p) => p.id === id);
      return { id, ...(view?.uuid === undefined ? {} : { uuid: view.uuid }) };
    },
  };
}
