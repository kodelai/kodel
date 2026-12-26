/**
 * The proposals of managers about the node's automations (`docs/automations.md`, "Proposals"):
 * `<base>/automations/proposals/<id>.json`, one file each, waiting or decided (kept a week, 50 at most).
 *
 * A manager's server writes a proposal and never an automation; the node applies one when a person accepted it. Both
 * work under one lock, so a proposal is never replaced in the middle of being accepted.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  AUTOMATION_PROPOSAL_ID,
  AUTOMATION_PROPOSAL_VERSION,
  AUTOMATION_REASON_MAX,
  type Automation,
  type AutomationFields,
  type AutomationProposal,
  type AutomationProposalKind,
  type AutomationSpec,
  agentFieldsProblem,
  agentTextProblem,
  applyAutomationFields,
  automationOnProblem,
  automationProblem,
  decodeAutomationProposal,
  encodeAutomationProposal,
  type ProjectRef,
  proposalConversation,
  sameAutomationSpec,
  specOf,
  timeHasPassed,
} from "@kodel-ai/pipeline-core/automations";
import { withFileLock } from "../file-lock";
import { writeAtomic } from "../pipeline-store";
import { automationsDir, newAutomationId, readAutomations } from "./store";

/** The most proposals that wait at once, and the most of them from clients over HTTP. */
export const MAX_WAITING_AUTOMATION_PROPOSALS = 20;
export const MAX_WAITING_REMOTE_AUTOMATION_PROPOSALS = 5;
const KEEP_DECIDED_MS = 7 * 24 * 3_600_000;
const KEEP_DECIDED = 50;

const proposalsDir = (base: string): string => join(automationsDir(base), "proposals");
const fileOf = (base: string, id: string): string => join(proposalsDir(base), `${id}.json`);

export async function readAutomationProposal(
  base: string,
  id: string,
): Promise<AutomationProposal | undefined> {
  if (!AUTOMATION_PROPOSAL_ID.test(id)) return undefined;
  let text: string;
  try {
    text = await readFile(fileOf(base, id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const read = decodeAutomationProposal(JSON.parse(text));
  if (!read.ok) throw new KodelError("CONFIG_INVALID", `the proposal ${id}: ${read.why}`);
  return read.proposal.id === id ? read.proposal : undefined;
}

/** Every proposal that can be read, newest first; one that cannot is passed over. */
export async function listAutomationProposals(base: string): Promise<AutomationProposal[]> {
  const names = await readdir(proposalsDir(base)).catch(() => [] as string[]);
  const read = await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map((name) =>
        readAutomationProposal(base, name.slice(0, -".json".length)).catch(() => undefined),
      ),
  );
  return read
    .filter((p) => p !== undefined)
    .sort((a, b) => b.proposed_at - a.proposed_at || (a.id < b.id ? 1 : -1));
}

/** Only inside `withAutomationProposals`. */
export async function writeAutomationProposal(
  base: string,
  proposal: AutomationProposal,
): Promise<void> {
  await writeAtomic(fileOf(base, proposal.id), encodeAutomationProposal(proposal));
}

export async function withAutomationProposals<T>(base: string, work: () => Promise<T>): Promise<T> {
  await mkdir(proposalsDir(base), { recursive: true, mode: 0o700 });
  return withFileLock(proposalsDir(base), work);
}

/**
 * Whether what it was made from is no longer there: the automation changed or was deleted since. Only for one that
 * waits; `automations` are all the node keeps.
 */
export function proposalIsOutdated(
  proposal: AutomationProposal,
  automations: readonly Pick<Automation, "id" | "rev" | "deleted_at">[],
): boolean {
  if (proposal.kind === "create") return false;
  const now = automations.find((a) => a.id === proposal.automation);
  return now === undefined || now.deleted_at !== undefined || now.rev !== proposal.rev;
}

/** Those a person can still accept: neither decided nor outdated. */
export async function waitingAutomationProposals(base: string): Promise<AutomationProposal[]> {
  const open = (await listAutomationProposals(base)).filter((p) => p.decision === undefined);
  if (open.length === 0) return [];
  const { automations } = await readAutomations(base);
  return open.filter((p) => !proposalIsOutdated(p, automations));
}

/** Remove the decided ones past their week and the oldest past fifty; an outdated one nobody discarded is closed. */
async function prune(
  base: string,
  all: readonly AutomationProposal[],
  automations: readonly Automation[],
  now: number,
): Promise<void> {
  let decided = 0;
  for (const p of all) {
    if (p.decision === undefined) {
      if (now - p.proposed_at > KEEP_DECIDED_MS && proposalIsOutdated(p, automations)) {
        await writeAutomationProposal(base, {
          ...p,
          decision: { outcome: "outdated", at: now, by: "kodel", edited: [] },
        });
      }
      continue;
    }
    decided++;
    if (decided > KEEP_DECIDED || now - p.decision.at > KEEP_DECIDED_MS) {
      await rm(fileOf(base, p.id), { force: true });
    }
  }
}

export interface ProposeAutomationInput {
  kind: AutomationProposalKind;
  /** Not for a new one. */
  automation?: string;
  fields?: AutomationFields;
  reason: string;
  /** The earlier proposal of a new automation this one takes the place of. */
  replaces?: string;
  by: { session?: string; conversation?: string; access?: string };
}

export interface ProposeAutomationContext {
  base: string;
  now: number;
  timeZone: string;
  /** The project with its lasting id, or nothing: this connection sees no such project. */
  project(id: string): ProjectRef | undefined;
  /** Whether this connection sees every project of the node: only it touches what works in all of them. */
  everyProject: boolean;
}

function refuse(message: string): never {
  throw new KodelError("INVALID_ARGUMENTS", message);
}

/** Whether a connection sees an automation: by the project it works in. */
export const automationSeen = (
  spec: Pick<AutomationSpec, "run">,
  context: Pick<ProposeAutomationContext, "project" | "everyProject">,
): boolean =>
  spec.run.project === undefined
    ? context.everyProject
    : context.everyProject || context.project(spec.run.project.id) !== undefined;

export const noAutomation = (id: string): string =>
  `there is no automation "${id}": automation_list names them`;

function checkFields(context: ProposeAutomationContext, fields: AutomationFields): void {
  const problem = agentFieldsProblem(fields);
  if (problem !== undefined) refuse(problem);
  if (typeof fields.project === "string" && context.project(fields.project) === undefined) {
    refuse(`the node serves no project "${fields.project}"`);
  }
}

/** The automation a proposal would leave, or why it cannot be proposed (thrown). */
function draftOf(
  context: ProposeAutomationContext,
  kind: AutomationProposalKind,
  old: Automation | undefined,
  fields: AutomationFields,
): AutomationSpec {
  const { now } = context;
  if (kind === "create" || kind === "change") {
    const base = old === undefined ? undefined : specOf(old);
    const made = applyAutomationFields(
      base,
      fields,
      context.timeZone,
      (id) => context.project(id) ?? { id },
    );
    if (!made.ok) return refuse(made.why);
    const { spec } = made;
    const problem =
      automationProblem(spec) ??
      (old?.enabled === true ? automationOnProblem(spec) : undefined) ??
      (kind === "create" && spec.on.length === 0 ? "say when it starts" : undefined);
    if (problem !== undefined) refuse(problem);
    if (!automationSeen(spec, context)) {
      refuse("a manager of every project is for a connection that sees every project");
    }
    if (fields.schedule !== undefined && timeHasPassed(spec, now)) {
      refuse("this time has passed: name a later one");
    }
    if (base !== undefined && sameAutomationSpec(base, spec)) {
      throw new KodelError("NOTHING_TO_CHANGE", "the automation is already so");
    }
    return spec;
  }
  if (old === undefined) return refuse("name the automation (`automation`)");
  const spec = specOf(old);
  if (kind !== "delete" && old.enabled === (kind === "enable")) {
    throw new KodelError("NOTHING_TO_CHANGE", `it is already ${old.enabled ? "on" : "off"}`);
  }
  if (kind === "enable") {
    const problem = automationOnProblem(spec);
    if (problem !== undefined) refuse(`it cannot be turned on: ${problem}; propose a change first`);
    if (timeHasPassed(spec, now)) {
      refuse("its time has passed: propose a change of the schedule first");
    }
  }
  return spec;
}

/** The automation of a manager's call, as this connection may see it. */
async function named(context: ProposeAutomationContext, id: string): Promise<Automation> {
  const { automations } = await readAutomations(context.base);
  const found = automations.find((a) => a.id === id && a.deleted_at === undefined);
  return found === undefined || !automationSeen(found, context) ? refuse(noAutomation(id)) : found;
}

/** What these fields would make, without keeping anything: a new automation, or `automation` changed. */
export async function checkAutomationFields(
  context: ProposeAutomationContext,
  input: { automation?: string; fields: AutomationFields },
): Promise<{ spec: AutomationSpec; was?: Automation }> {
  checkFields(context, input.fields);
  const was = input.automation === undefined ? undefined : await named(context, input.automation);
  const spec = draftOf(context, was === undefined ? "create" : "change", was, input.fields);
  return { spec, ...(was === undefined ? {} : { was }) };
}

/** The automations this connection sees, and what of them waits for the person. */
export async function visibleAutomations(context: ProposeAutomationContext): Promise<{
  automations: Automation[];
  proposals: AutomationProposal[];
}> {
  const { automations } = await readAutomations(context.base);
  const live = automations.filter((a) => a.deleted_at === undefined);
  const proposals = (await listAutomationProposals(context.base)).filter(
    (p) => p.decision === undefined && !proposalIsOutdated(p, live) && proposalSeen(p, context),
  );
  return { automations: live.filter((a) => automationSeen(a, context)), proposals };
}

/** Whether a connection sees a proposal: only when it sees every project the proposal concerns. */
const proposalSeen = (
  p: AutomationProposal,
  context: Pick<ProposeAutomationContext, "project" | "everyProject">,
): boolean =>
  context.everyProject ||
  (p.node === undefined && p.projects.every((id) => context.project(id) !== undefined));

/** Keep a proposal of a manager for the person. Nothing about an automation changes by it. */
export async function proposeAutomation(
  context: ProposeAutomationContext,
  input: ProposeAutomationInput,
): Promise<{ proposal: AutomationProposal; replaced: string[] }> {
  const { base, now } = context;
  const reason = input.reason.trim();
  const said =
    agentTextProblem("`reason`", reason, true) ??
    (reason === "" ? "say why in `reason`" : undefined) ??
    (reason.length > AUTOMATION_REASON_MAX ? "`reason` is too long" : undefined);
  if (said !== undefined) refuse(said);
  const fields = input.fields ?? {};
  const count = Object.keys(fields).length;
  if (input.kind === "create" && input.automation !== undefined) {
    refuse("a new automation has no id yet: leave `automation` out");
  }
  if (input.kind !== "create" && input.automation === undefined) {
    refuse("name the automation (`automation`)");
  }
  if (input.kind !== "create" && input.replaces !== undefined) {
    refuse(
      "`replaces` is for a new automation; another proposal takes its earlier one's place itself",
    );
  }
  if (input.kind !== "create" && input.kind !== "change" && count > 0) {
    refuse(`to ${input.kind} it takes no \`fields\`: propose a change for them`);
  }
  if (input.kind === "change" && count === 0) refuse("name the fields that change in `fields`");
  // Before the lock and the reads: a text that is not kept is refused whatever the automations are.
  checkFields(context, fields);

  return withAutomationProposals(base, async () => {
    const all = await listAutomationProposals(base);
    const { automations } = await readAutomations(base);
    const old =
      input.automation === undefined
        ? undefined
        : automations.find((a) => a.id === input.automation && a.deleted_at === undefined);
    if (input.automation !== undefined && (old === undefined || !automationSeen(old, context))) {
      return refuse(noAutomation(input.automation));
    }
    const spec = draftOf(context, input.kind, old, fields);

    const mine = proposalConversation({ role: "manager", ...input.by });
    const ours = (p: AutomationProposal) =>
      p.decision === undefined && mine !== undefined && proposalConversation(p.by) === mine;
    const replaced = all.filter((p) =>
      input.kind === "create" ? p.id === input.replaces : ours(p) && p.automation === old?.id,
    );
    if (input.replaces !== undefined) {
      const earlier = replaced[0];
      if (earlier === undefined || !ours(earlier) || earlier.kind !== "create") {
        refuse(
          "`replaces` names a proposal of a new automation from this conversation that still waits",
        );
      }
    }
    const waits = all.filter(
      (p) =>
        p.decision === undefined && !replaced.includes(p) && !proposalIsOutdated(p, automations),
    );
    if (
      input.by.session === undefined &&
      waits.filter((p) => p.by.session === undefined).length >=
        MAX_WAITING_REMOTE_AUTOMATION_PROPOSALS
    ) {
      refuse(
        `${MAX_WAITING_REMOTE_AUTOMATION_PROPOSALS} proposals of MCP clients already wait for the person; ask them to decide those first`,
      );
    }
    if (waits.length >= MAX_WAITING_AUTOMATION_PROPOSALS) {
      refuse(
        `${MAX_WAITING_AUTOMATION_PROPOSALS} proposals of automations already wait for the person; ask them to decide those first`,
      );
    }

    const concerned = [old?.run.project?.id, spec.run.project?.id].filter((p) => p !== undefined);
    const proposal: AutomationProposal = {
      v: AUTOMATION_PROPOSAL_VERSION,
      id: `aup_${randomBytes(6).toString("hex")}`,
      kind: input.kind,
      automation: old?.id ?? newAutomationId(),
      name: old?.name ?? spec.name,
      ...(old === undefined ? { spec } : { rev: old.rev }),
      ...(input.kind === "change" ? { fields } : {}),
      projects: [...new Set(concerned)],
      ...((old !== undefined && old.run.project === undefined) || spec.run.project === undefined
        ? { node: true as const }
        : {}),
      reason,
      by: {
        role: "manager",
        ...(input.by.session === undefined ? {} : { session: input.by.session }),
        ...(input.by.conversation === undefined ? {} : { conversation: input.by.conversation }),
        ...(input.by.access === undefined ? {} : { access: input.by.access }),
      },
      proposed_at: now,
    };
    // The new one first: a server killed between the two leaves both waiting, never none.
    await writeAutomationProposal(base, proposal);
    for (const p of replaced) {
      await writeAutomationProposal(base, {
        ...p,
        decision: {
          outcome: "replaced",
          at: now,
          by: "manager",
          edited: [],
          replaced_by: proposal.id,
        },
      });
    }
    await prune(base, all, automations, now).catch(() => undefined);
    return { proposal, replaced: replaced.map((p) => p.id) };
  });
}
