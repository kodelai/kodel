/**
 * The workspace setups of a project as its settings show them (TASK-8K3T, `docs/workspaces.md`): a card's lines, the
 * draft the three steps edit, the setup it becomes, and a check's stages in the person's words. Pure: a test reads it
 * without a browser.
 */
import type {
  SandboxModeName,
  SetupTryView,
  WorkspaceItemView,
  WorkspaceSetupView,
} from "@kodel-ai/node-client";
import type { SetupVolume, WorkspaceSetup, WorkspaceSetupStage } from "@kodel-ai/pipeline-core";

export const DEFAULT_SLUG = "default";

/** What the three steps edit: every field as the person types it. */
export interface SetupDraft {
  slug?: string;
  name: string;
  afterClone: string[];
  diskVolumes: SetupVolume[];
  dockerOn: boolean;
  image: string;
  pullAlways: boolean;
  beforeClone: string[];
  limitsOn: boolean;
  memory: string;
  cpus: string;
  dockerVolumes: SetupVolume[];
  /** Kept as they were: the rules of the queue that choose it (until they move to the queue's settings). */
  select?: WorkspaceSetup["select"];
  workspace?: WorkspaceSetup["workspace"];
}

export const emptyDraft = (): SetupDraft => ({
  name: "",
  afterClone: [],
  diskVolumes: [],
  dockerOn: false,
  image: "",
  pullAlways: false,
  beforeClone: [],
  limitsOn: true,
  memory: "4g",
  cpus: "2",
  dockerVolumes: [],
});

export function draftOf(setup: WorkspaceSetup): SetupDraft {
  const docker = setup.sandbox?.docker;
  const limits = docker?.limits;
  return {
    slug: setup.slug,
    name: setup.name,
    afterClone: [...setup.post_setup],
    diskVolumes: [...(setup.sandbox?.disk?.volumes ?? [])],
    dockerOn: docker !== undefined,
    image: docker?.image ?? "",
    pullAlways: docker?.pull === "always",
    beforeClone: [...(docker?.before_clone ?? [])],
    limitsOn: limits !== "off",
    memory: (limits !== "off" ? limits?.memory : undefined) ?? "4g",
    cpus: String((limits !== "off" ? limits?.cpus : undefined) ?? 2),
    dockerVolumes: [...(docker?.volumes ?? [])],
    ...(setup.select === undefined ? {} : { select: setup.select }),
    ...(setup.workspace === undefined ? {} : { workspace: setup.workspace }),
  };
}

/** A slug from a name: lowercase, every other character a `-`, as the node takes it. */
export function slugOf(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 63) || "setup"
  );
}

/** The setup a draft becomes, as its file will hold it. */
export function setupOf(d: SetupDraft): WorkspaceSetup {
  const cpus = Number(d.cpus);
  const docker = d.dockerOn
    ? {
        ...(d.image.trim() === "" ? {} : { image: d.image.trim() }),
        ...(d.pullAlways ? { pull: "always" as const } : {}),
        ...(d.beforeClone.length === 0 ? {} : { before_clone: [...d.beforeClone] }),
        ...(d.limitsOn
          ? d.memory.trim() === "4g" && cpus === 2
            ? {}
            : {
                limits: {
                  ...(d.memory.trim() === "" ? {} : { memory: d.memory.trim() }),
                  ...(Number.isFinite(cpus) && cpus > 0 ? { cpus } : {}),
                },
              }
          : { limits: "off" as const }),
        ...(d.dockerVolumes.length === 0 ? {} : { volumes: [...d.dockerVolumes] }),
      }
    : undefined;
  const disk = d.diskVolumes.length === 0 ? undefined : { volumes: [...d.diskVolumes] };
  return {
    version: 2,
    slug: d.slug ?? slugOf(d.name),
    name: d.name.trim(),
    post_setup: [...d.afterClone],
    ...(d.select === undefined ? {} : { select: d.select }),
    ...(d.workspace === undefined ? {} : { workspace: d.workspace }),
    ...(disk === undefined && docker === undefined
      ? {}
      : {
          sandbox: {
            ...(disk === undefined ? {} : { disk }),
            ...(docker === undefined ? {} : { docker }),
          },
        }),
  };
}

/** Why a step cannot go on, or nothing. */
export function stepProblem(
  step: 1 | 2 | 3,
  d: SetupDraft,
  taken: readonly string[],
): string | undefined {
  if (step === 1) {
    if (d.name.trim() === "") return "Name the setup.";
    if (d.slug === undefined && taken.includes(slugOf(d.name)))
      return "A setup of this name is there already.";
    if (d.slug === undefined && slugOf(d.name) === "try") return "A setup cannot be called try.";
  }
  if (step === 2 && d.dockerOn && d.limitsOn) {
    if (!/^[1-9][0-9]*[bkmg]?$/.test(d.memory.trim())) return "Memory is a size like 4g or 512m.";
    if (!(Number(d.cpus) > 0)) return "CPUs is a number above 0.";
  }
  return undefined;
}

/** The registry an image is pulled from, as docker reads its name: Docker Hub when it names no host. */
export function registryOf(image: string): string {
  const name = image.trim().split("@")[0] ?? "";
  const first = name.split("/")[0] ?? "";
  return name.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")
    ? first.toLowerCase()
    : "docker.io";
}

/** Who chooses a setup: the rules of its file in words, or the Default's own line. */
export function chosenBy(setup: WorkspaceSetup): string {
  if (setup.slug === DEFAULT_SLUG) return "Every task no other setup is chosen for";
  const s = setup.select;
  if (s === undefined) return "No task yet: add a rule in the queue";
  const parts = [
    ...(s.labels === undefined ? [] : [`labelled ${s.labels.join(" or ")}`]),
    ...(s.types === undefined ? [] : [`of type ${s.types.join(" or ")}`]),
    ...(s.pipelines === undefined ? [] : [`in the pipeline ${s.pipelines.join(" or ")}`]),
  ];
  return parts.length === 0 ? "No task yet: add a rule in the queue" : `Tasks ${parts.join(", ")}`;
}

/** A card's lines of the sandbox: the block of each mode, the Default's said where its own is missing. */
export function sandboxLines(
  view: WorkspaceSetupView,
  defaults: WorkspaceSetup | undefined,
): { mode: SandboxModeName; text: string; fromDefault?: boolean }[] {
  const own = view.setup.sandbox;
  const vols = (list: SetupVolume[] | undefined) =>
    (list ?? []).map(
      (v) =>
        `${v.path}${v.to === undefined ? "" : ` → ${v.to}`}${v.access === "read" ? " (read)" : ""}`,
    );
  const lines: { mode: SandboxModeName; text: string; fromDefault?: boolean }[] = [];
  const disk =
    own?.disk ?? (view.setup.slug === DEFAULT_SLUG ? undefined : defaults?.sandbox?.disk);
  lines.push(
    own?.disk === undefined && view.setup.slug !== DEFAULT_SLUG
      ? { mode: "disk", text: "no block — Default is used", fromDefault: true }
      : { mode: "disk", text: vols(disk?.volumes).join(", ") || "nothing of the node opened" },
  );
  const docker = own?.docker;
  if (docker === undefined) {
    lines.push(
      view.setup.slug === DEFAULT_SLUG
        ? { mode: "docker", text: "the node's default image" }
        : { mode: "docker", text: "no block — Default is used", fromDefault: true },
    );
  } else {
    const limits =
      docker.limits === "off"
        ? "no limits"
        : `${docker.limits?.memory ?? "4g"} · ${docker.limits?.cpus ?? 2} CPUs`;
    lines.push({
      mode: "docker",
      text: [
        docker.image ?? "the node's default image",
        docker.pull === "always" ? "pulled for each workspace" : undefined,
        limits,
        ...vols(docker.volumes),
      ]
        .filter((x) => x !== undefined)
        .join(" · "),
    });
  }
  return lines;
}

const MARK: Readonly<Record<WorkspaceSetupStage["state"], string>> = {
  waiting: "○",
  running: "●",
  done: "✓",
  failed: "✕",
  skipped: "–",
};

/** A stage of a preparation as one line. */
export function stageLine(s: WorkspaceSetupStage): {
  mark: string;
  text: string;
  state: string;
  span?: string;
} {
  const what =
    s.stage === "clone"
      ? "Clone"
      : s.stage === "image"
        ? "Image"
        : s.stage === "before_clone"
          ? "Before the clone"
          : "After the clone";
  const span =
    s.started_at !== undefined && s.ended_at !== undefined
      ? spanText(Date.parse(s.ended_at) - Date.parse(s.started_at))
      : undefined;
  return {
    mark: MARK[s.state],
    state: s.state,
    text: `${what}${s.command === undefined ? "" : ` · ${s.command}`}${s.note === undefined ? "" : ` — ${s.note}`}${s.exit !== undefined && s.exit !== 0 ? ` (exit ${s.exit})` : ""}`,
    ...(span === undefined ? {} : { span }),
  };
}

export function spanText(ms: number): string {
  if (!(ms >= 0)) return "";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** What a check says at its end. */
export function tryWords(t: SetupTryView): string {
  if (t.state === "running") return "Checking…";
  if (t.state === "stopped") return "Stopped.";
  if (t.state === "failed") return t.message ?? "The check failed.";
  const engines = t.check?.engines ?? [];
  if (t.check?.git === false) return "The workspace was made, but git does not answer in it.";
  return engines.length === 0
    ? "The workspace was made. No engine answers in it: install one with a command before the clone, or in the image."
    : `The workspace was made; git and ${engines.join(", ")} answer in it.`;
}

/** The workspace a run works in: the one made for it, or the task's one it joined. */
export function workspaceOfRun(
  list: readonly WorkspaceItemView[],
  runId: string,
): WorkspaceItemView | undefined {
  const label = `run:${runId}`;
  return list.find((w) => w.owner === label) ?? list.find((w) => w.in_use_by.includes(label));
}

const msOf = (s: WorkspaceSetupStage): number | undefined =>
  s.started_at !== undefined && s.ended_at !== undefined
    ? Date.parse(s.ended_at) - Date.parse(s.started_at)
    : undefined;

/** How long the whole preparation took, from its first stage's start to its last stage's end. */
export function prepTotal(stages: readonly WorkspaceSetupStage[]): number | undefined {
  const starts = stages.map((s) => s.started_at).filter((x): x is string => x !== undefined);
  const ends = stages.map((s) => s.ended_at).filter((x): x is string => x !== undefined);
  if (starts.length === 0 || ends.length === 0) return undefined;
  const from = Math.min(...starts.map(Date.parse));
  const to = Math.max(...ends.map(Date.parse));
  return to >= from ? to - from : undefined;
}

/** How long `before_clone` took, when it was long enough (20 s) to be worth an image of one's own. */
export function slowBeforeClone(stages: readonly WorkspaceSetupStage[]): number | undefined {
  const ms = stages
    .filter((s) => s.stage === "before_clone")
    .map(msOf)
    .reduce<number>((sum, x) => sum + (x ?? 0), 0);
  return ms >= 20_000 ? ms : undefined;
}
