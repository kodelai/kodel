/** @jsxImportSource preact */
/**
 * A skill an agent proposed (`docs/skills.md`, "Proposals"), from the manager's conversation: a short card
 * (`ui://kodel/skill-proposal`) that opens the proposal in a panel beside the conversation, where the person reads
 * its text, as a difference from the skill as it is for a change, and accepts or discards it. No agent is given it
 * before. What became of a proposal is read from the node: one that no longer waits was accepted or discarded.
 */
import type { SkillProposalView } from "@kodel-ai/node-client";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import { useEffect, useState } from "preact/hooks";
import type { CardProps } from "./cards";
import { useClient } from "./context";
import { DiffBox } from "./pipeline-parts";
import { diffCounts, lineDiff } from "./pipelines-model";
import { SKILL_SAVED_EVENT } from "./skills-section";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Opens a proposal in a panel (`workspace.tsx` listens). */
export const SKILL_PROPOSAL_WINDOW_EVENT = "kodel:skill-proposal-window";
export function openSkillProposal(id: string) {
  window.dispatchEvent(
    new CustomEvent<{ id: string }>(SKILL_PROPOSAL_WINDOW_EVENT, { detail: { id } }),
  );
}

/** A proposal was decided in its panel: its cards read again and say how. */
const DECIDED_EVENT = "kodel:skill-proposal-decided";
type Outcome = "accepted" | "discarded";
interface Decided {
  id: string;
  outcome: Outcome;
}

const ROLE_WORDS = { worker: "workers", manager: "managers" } as const;

function placeOf(p: { scope: "project" | "node"; project?: string }): string {
  return p.scope === "node" ? "Node" : `Project ${p.project ?? ""}`.trim();
}

/** `ui://kodel/skill-proposal`: the proposal in a few words, and the way to read and decide it. */
export function SkillProposalCard(props: CardProps) {
  const api = useClient();
  const snap = props.show.snapshot as CardSnapshot<"show_skill_proposal">;
  /** Whether it still waits: unknown while asked, and when the node cannot say. */
  const [waits, setWaits] = useState<boolean | undefined>(undefined);
  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  const read = () =>
    api.skillProposals().then(
      (list) => setWaits(list.some((p) => p.id === snap.id)),
      () => setWaits(undefined),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again for another proposal
  useEffect(() => {
    void read();
    const onDecided = (e: Event) => {
      const d = (e as CustomEvent<Decided>).detail;
      if (d?.id !== snap.id) return;
      setOutcome(d.outcome);
      setWaits(false);
    };
    window.addEventListener(DECIDED_EVENT, onDecided);
    return () => window.removeEventListener(DECIDED_EVENT, onDecided);
  }, [snap.id]);
  const done = waits === false;
  return (
    <section
      class={`uc uc-skillcard ${done ? "decided" : "waiting"}`}
      data-ui={props.show.uri}
      data-proposal={snap.id}
      data-state={done ? (outcome ?? "decided") : "waits"}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span>{snap.change ? "Skill change proposed" : "Skill proposed"}</span>
          <b>/{snap.name}</b>
          {done ? (
            <span
              class={`uc-done${outcome === "accepted" ? " approved" : outcome === "discarded" ? " rejected" : ""}`}
            >
              {outcome === "accepted"
                ? "Accepted"
                : outcome === "discarded"
                  ? "Discarded"
                  : "Decided"}
            </span>
          ) : null}
        </div>
        <div class="uc-meta">
          <span>{placeOf(snap)}</span>
          <span>For {snap.roles.map((r) => ROLE_WORDS[r]).join(" and ")}</span>
          <span>
            {snap.files} file{snap.files === 1 ? "" : "s"}
          </span>
        </div>
        <div class="uc-words uc-pwords uc-skilldesc">{snap.description}</div>
        <div class="uc-acts">
          <span class="ws-sp" />
          <button
            type="button"
            class={`ws-btn${done ? "" : " primary"}`}
            disabled={done}
            onClick={() => openSkillProposal(snap.id)}
          >
            {snap.change ? "Review changes" : "Review"}
          </button>
        </div>
      </div>
    </section>
  );
}

/** One file of a proposal beside the skill as it is: new, changed, removed or the same. */
interface FileRow {
  path: string;
  before?: string;
  after?: string;
}

function filesOf(p: SkillProposalView): FileRow[] {
  const rows = new Map<string, FileRow>();
  for (const f of p.current ?? []) rows.set(f.path, { path: f.path, before: f.text });
  for (const f of p.files)
    rows.set(f.path, { ...(rows.get(f.path) ?? { path: f.path }), after: f.text });
  // SKILL.md first, then by path.
  return [...rows.values()].sort((a, b) =>
    a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path),
  );
}

function FileDiff(props: { row: FileRow; change: boolean }) {
  const { row } = props;
  const state =
    row.before === undefined
      ? "new"
      : row.after === undefined
        ? "removed"
        : row.before === row.after
          ? "same"
          : "changed";
  const lines = props.change ? lineDiff(row.before ?? "", row.after ?? "") : undefined;
  const counts = lines === undefined ? undefined : diffCounts(lines);
  return (
    <div class="ws-skill-file" data-path={row.path} data-state={state}>
      <div class="ws-skill-fhead">
        <span class="ws-mono">{row.path}</span>
        {props.change && state !== "changed" ? <span class="ws-src-badge">{state}</span> : null}
        {counts !== undefined && state !== "same" ? (
          <span class="ws-skill-counts">
            <span class="add">+{counts.add}</span> <span class="del">−{counts.del}</span>
          </span>
        ) : null}
      </div>
      {lines === undefined ? (
        <pre class="ws-skill-text">{row.after ?? ""}</pre>
      ) : state === "same" ? null : (
        <DiffBox lines={lines} />
      )}
    </div>
  );
}

/** The panel of a proposal: why, its text or its difference, and Accept or Discard. */
export function SkillProposalPanel(props: { id: string }) {
  const api = useClient();
  const [proposal, setProposal] = useState<SkillProposalView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  useEffect(() => {
    setProposal(undefined);
    api.skillProposals().then(
      (list) => setProposal(list.find((p) => p.id === props.id) ?? null),
      (e) => {
        setError(messageOf(e));
        setProposal(null);
      },
    );
  }, [props.id]);
  if (proposal === undefined)
    return <div class="ws-skill-panel ws-faint">Reading the proposal…</div>;
  const decided = (outcome: Outcome) => {
    window.dispatchEvent(
      new CustomEvent<Decided>(DECIDED_EVENT, { detail: { id: props.id, outcome } }),
    );
    window.dispatchEvent(new Event(SKILL_SAVED_EVENT));
  };
  const act = async (accept: boolean) => {
    if (!proposal) return;
    setBusy(true);
    setError(undefined);
    try {
      if (accept) {
        const done = await api.acceptSkillProposal(proposal.id);
        setNotice(
          done.commit === undefined
            ? `Accepted: agents are given /${proposal.name} from now on.`
            : `Accepted: written to ${done.commit}. Agents get it once you commit it.`,
        );
        decided("accepted");
      } else {
        await api.discardSkillProposal(proposal.id);
        setNotice(`Discarded: /${proposal.name} is not written.`);
        decided("discarded");
      }
    } catch (e) {
      setError(`Not done: ${messageOf(e)}`);
    } finally {
      setBusy(false);
    }
  };
  if (proposal === null) {
    return (
      <div class="ws-skill-panel" id="ws-skill-proposal">
        {error !== undefined ? <p class="ws-bad">{error}</p> : null}
        <p class="ws-faint">This proposal no longer waits: it was accepted or discarded.</p>
      </div>
    );
  }
  const rows = filesOf(proposal);
  const gone = proposal.change && proposal.current === undefined;
  return (
    <div class="ws-skill-panel" id="ws-skill-proposal" data-proposal={proposal.id}>
      <div class="ws-skill-phead">
        <b>/{proposal.name}</b>
        <span class="ws-src-badge">{proposal.change ? "Change" : "New"}</span>
        <span class="ws-src-badge">{placeOf(proposal)}</span>
      </div>
      <div>
        <div class="uc-lbl">Why, in the agent's words</div>
        <div class="uc-words uc-pwords">{proposal.why}</div>
      </div>
      {gone ? (
        <p class="ws-bad">The skill this changes is gone; accepting it will be refused.</p>
      ) : null}
      {rows.map((row) => (
        <FileDiff key={row.path} row={row} change={proposal.change && !gone} />
      ))}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {notice !== undefined ? (
        <p class="ws-ok" id="ws-skill-proposal-notice">
          {notice}
        </p>
      ) : (
        <div class="ws-skill-acts">
          <button type="button" class="ws-btn" disabled={busy} onClick={() => void act(false)}>
            Discard
          </button>
          <button
            type="button"
            class="ws-btn primary"
            disabled={busy}
            onClick={() => void act(true)}
          >
            Accept
          </button>
        </div>
      )}
    </div>
  );
}
