/**
 * Stages and their owners (F2, `docs/pipelines.md`, "Stages and owners"). A stage is a part of a pipeline owned by
 * a role; a node may name its own owner. The engine never interprets a role: it names the roles an action or a
 * change needs, and the host knows who holds them. Pure.
 */
import { canonicalNode, stableJson } from "./canonical";
import { type EdgeSpec, IMPLICIT_STAGE, type NodeSpec, type PipelineSpec } from "./pipeline";
import { defaultRegistry, type Registry } from "./registry";

/** A stage as people see it: a declared one, or the one stage of a pipeline that declares none. */
export interface StageView {
  id: string;
  name?: string;
  /** Any one of these roles owns it; empty: nobody is named, and the host's policy decides. */
  owner: string[];
}

/** The stages of a pipeline, in their order; one `main` stage owned by the pipeline's owner when it declares none. */
export function stagesOf(spec: PipelineSpec): StageView[] {
  if (spec.stages === undefined) return [{ id: IMPLICIT_STAGE, owner: spec.owner ?? [] }];
  return spec.stages.map((stage) => ({
    id: stage.id,
    ...(stage.name === undefined ? {} : { name: stage.name }),
    owner: stage.owner ?? spec.owner ?? [],
  }));
}

/** The id of the stage a node belongs to; `main` when the pipeline declares no stages. */
export function stageOf(spec: PipelineSpec, slug: string): string {
  if (spec.stages === undefined) return IMPLICIT_STAGE;
  return spec.nodes.find((n) => n.slug === slug)?.stage ?? IMPLICIT_STAGE;
}

/** The roles that own a stage: its own, else the pipeline's; empty when nobody is named. */
export function stageOwners(spec: PipelineSpec, stage: string): string[] {
  return stagesOf(spec).find((s) => s.id === stage)?.owner ?? spec.owner ?? [];
}

/**
 * The roles that own a node: its own owner, else its stage's, else the pipeline's. Any one of them decides its
 * gate, answers its questions and deals with its problems. Empty: nobody is named, and the host's policy decides.
 */
export function ownersOf(spec: PipelineSpec, slug: string): string[] {
  const node = spec.nodes.find((n) => n.slug === slug);
  if (node?.owner !== undefined) return node.owner;
  return stageOwners(spec, stageOf(spec, slug));
}

/** The edges that go from one stage into another: the hand-offs (and the ways back) between stages. */
export function handoffsOf(spec: PipelineSpec): EdgeSpec[] {
  if (spec.stages === undefined) return [];
  return spec.edges.filter((e) => stageOf(spec, e.from) !== stageOf(spec, e.to));
}

/**
 * The roles one approval must come from: any one of `roles`. Every group of a change must approve it. Empty
 * `roles`: the part has no owner named, and the host's policy says who approves.
 */
export interface RoleGroup {
  /** `pipeline`, `stage:<id>` or `node:<slug>`: what the group owns, stable across a proposal's life. */
  key: string;
  roles: string[];
}

export interface ChangeRights {
  /** The stages whose parts the change touches (of the version before, and the new stages a node moves to). */
  stages: string[];
  /** The change touches the structure: the stages, the owners, the hand-offs, the pipeline's own fields. */
  structure: boolean;
  /**
   * The change names another owner of the whole pipeline (or the pipeline is new): no role in the text may grant
   * that, so the host's own right to administer the project is needed besides the groups (on a node: the person).
   */
  admin: boolean;
  /** Every group that must approve, in a stable order: the pipeline first, then stages, then steps. */
  groups: RoleGroup[];
}

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

/** What a node is apart from its owner and stage: the forms the run compares, its tools, push and words. */
const bodyOf = (spec: PipelineSpec, node: NodeSpec) => ({
  forms: canonicalNode(spec, node),
  tools: node.tools ?? null,
  push: node.push ?? null,
  name: node.name ?? null,
  description: node.description ?? null,
  expected_duration: node.expected_duration ?? null,
});

/**
 * The nodes `d` stands in front of: every way from the first node to them passes `d`. A change that opens a way
 * around a gate takes the gate's decision away from its owner, so it needs that owner (R4).
 */
function dominated(spec: PipelineSpec, d: string): Set<string> {
  const reach = (skip?: string) => {
    const seen = new Set<string>();
    if (spec.entry === skip) return seen;
    const queue = [spec.entry];
    seen.add(spec.entry);
    for (let slug = queue.shift(); slug !== undefined; slug = queue.shift()) {
      for (const edge of spec.edges) {
        if (edge.from !== slug || edge.to === skip || seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
    return seen;
  };
  const all = reach();
  const without = reach(d);
  return new Set([...all].filter((slug) => slug !== d && !without.has(slug)));
}

/**
 * Which roles must approve a change of a pipeline, worked out on the version before (R2): nobody grants himself a
 * part by naming his role in the text he changes. `before` absent: a new pipeline, which needs the host's admin
 * right and the owner it names.
 */
export function changeRights(
  before: PipelineSpec | undefined,
  after: PipelineSpec,
  registry: Registry = defaultRegistry(),
): ChangeRights {
  if (before === undefined) {
    return {
      stages: stagesOf(after).map((s) => s.id),
      structure: true,
      admin: true,
      groups: [{ key: "pipeline", roles: after.owner ?? [] }],
    };
  }
  const groups = new Map<string, RoleGroup>();
  const stages = new Set<string>();
  let structure = false;
  const old = new Map(before.nodes.map((n) => [n.slug, n]));
  const now = new Map(after.nodes.map((n) => [n.slug, n]));
  const beforeStages = new Set(stagesOf(before).map((s) => s.id));

  const needPipeline = () => {
    structure = true;
  };
  const needStage = (stage: string) => {
    // A stage the version before has not is new, and a new stage is the structure's.
    if (!beforeStages.has(stage)) {
      needPipeline();
      return;
    }
    stages.add(stage);
    groups.set(`stage:${stage}`, { key: `stage:${stage}`, roles: stageOwners(before, stage) });
  };
  /** The owner of a node as it was: its own owner when it had one, else its stage. */
  const needNode = (slug: string) => {
    const node = old.get(slug);
    if (node === undefined) {
      const added = now.get(slug);
      if (added !== undefined) needStage(stageOf(after, slug));
      return;
    }
    stages.add(stageOf(before, slug));
    if (node.owner !== undefined) {
      groups.set(`node:${slug}`, { key: `node:${slug}`, roles: node.owner });
    } else {
      needStage(stageOf(before, slug));
    }
  };

  // The pipeline's own fields. `defaults` are folded into the nodes when the file is read, so they show up as a
  // change of the nodes they reach: every stage whose steps they change approves, not only the structure.
  const admin = !same(before.owner ?? null, after.owner ?? null);
  if (admin) needPipeline();
  if (
    before.name !== after.name ||
    (before.description ?? null) !== (after.description ?? null) ||
    !same(before.tools ?? null, after.tools ?? null) ||
    before.entry !== after.entry
  ) {
    needPipeline();
  }
  const oldStages = new Map((before.stages ?? []).map((s) => [s.id, s]));
  const newStages = new Map((after.stages ?? []).map((s) => [s.id, s]));
  const order = (spec: PipelineSpec) => (spec.stages ?? []).map((s) => s.id);
  if (!same(order(before), order(after))) needPipeline();
  for (const [id, stage] of oldStages) {
    const next = newStages.get(id);
    if (next === undefined) {
      needPipeline();
      needStage(id);
    } else if (!same(stage.owner ?? null, next.owner ?? null)) {
      // The owner that loses the stage approves as well as the pipeline's (R2).
      needPipeline();
      needStage(id);
    } else if ((stage.name ?? null) !== (next.name ?? null)) {
      needPipeline();
    }
  }
  // Declaring stages at all, or dropping them, moves every step: the one stage `main` approves with the structure.
  if ((before.stages === undefined) !== (after.stages === undefined)) {
    needPipeline();
    for (const id of beforeStages) needStage(id);
  }

  for (const node of after.nodes) {
    const prev = old.get(node.slug);
    if (prev === undefined) {
      needStage(stageOf(after, node.slug));
      if (node.owner !== undefined) needPipeline();
      continue;
    }
    if (stageOf(before, node.slug) !== stageOf(after, node.slug)) {
      needPipeline();
      needNode(node.slug);
      needStage(stageOf(after, node.slug));
    }
    if (!same(prev.owner ?? null, node.owner ?? null)) {
      needPipeline();
      needNode(node.slug);
    }
    if (!same(bodyOf(before, prev), bodyOf(after, node))) needNode(node.slug);
    // A node that names another as its gate (`merge.approval`) moves that gate's decision: the old one approves.
    const refs = (n: NodeSpec) =>
      registry
        .node(n.kind)
        ?.refersTo?.(n.params)
        .map((r) => r.slug) ?? [];
    for (const slug of refs(prev)) {
      if (!refs(node).includes(slug)) needNode(slug);
    }
  }
  for (const node of before.nodes) {
    if (!now.has(node.slug)) {
      needNode(node.slug);
      needStage(stageOf(before, node.slug));
    }
  }

  const key = (e: EdgeSpec) => `${e.from}\u0000${e.to}\u0000${e.when}`;
  const oldEdges = new Map(before.edges.map((e) => [key(e), e]));
  const newEdges = new Map(after.edges.map((e) => [key(e), e]));
  const changedEdges = [
    ...[...oldEdges].filter(([k]) => !newEdges.has(k)).map(([, e]) => ({ e, spec: before })),
    ...[...newEdges].filter(([k]) => !oldEdges.has(k)).map(([, e]) => ({ e, spec: after })),
  ];
  for (const { e, spec } of changedEdges) {
    needNode(e.from);
    needNode(e.to);
    if (stageOf(spec, e.from) !== stageOf(spec, e.to)) needPipeline();
  }

  // A way around a gate or a step with its own owner: what it stood in front of, it no longer does (R4).
  for (const node of before.nodes) {
    if (node.kind !== "human" && node.owner === undefined) continue;
    if (!now.has(node.slug)) continue;
    const was = dominated(before, node.slug);
    const is = dominated(after, node.slug);
    if ([...was].some((slug) => now.has(slug) && !is.has(slug))) needNode(node.slug);
  }

  const ordered: RoleGroup[] = [];
  if (structure) ordered.push({ key: "pipeline", roles: before.owner ?? [] });
  const stageOrder = [...beforeStages];
  for (const id of stageOrder) {
    const group = groups.get(`stage:${id}`);
    if (group !== undefined) ordered.push(group);
  }
  for (const node of before.nodes) {
    const group = groups.get(`node:${node.slug}`);
    if (group !== undefined) ordered.push(group);
  }
  return {
    stages: stageOrder.filter((id) => stages.has(id)),
    structure,
    admin,
    groups: ordered,
  };
}
