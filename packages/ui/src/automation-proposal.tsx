/** @jsxImportSource preact */
/**
 * What a manager proposed about an automation (`docs/automations.md`, "Proposals"): a short card in the conversation,
 * and a panel where the person reads it in the form of an automation, corrects any field and decides. Every line but
 * the reason is computed from the automation and the proposal, never from the manager's words. An automation the
 * manager shows is a card too: only the person's press of its Run now starts it.
 */
import type {
  AutomationFacts,
  AutomationProposalDetail,
  AutomationProposalView,
} from "@kodel-ai/node-client";
import { type AutomationChange, automationFacts } from "@kodel-ai/pipeline-core/automations";
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import { useContext, useEffect, useMemo, useState } from "preact/hooks";
import { FormFields, goPanel, modelProblem, useEngines } from "./automation-form";
import { messageOf, type Read, useAutomationRead } from "./automation-parts";
import {
  type AutomationDraft,
  automationFormHash,
  automationHash,
  browserZone,
  draftChanges,
  draftOfSpec,
  draftProblem,
  FIELD_WORDS,
  fieldMark,
  GONE_WORDS,
  moneyWords,
  OUTDATED_WORDS,
  PROPOSAL_TITLES,
  proposalBadge,
  proposalWords,
  REPLACED_WORDS,
  runsOnOf,
  specOfDraft,
  zoneNote,
} from "./automations-model";
import { CardVia } from "./card-gate";
import type { CardProps } from "./cards";
import { useClient } from "./context";
import type { NodeData } from "./node-data";

const FORM = "ws-auprop";
/** What is typed over a proposal, kept while the page lives: its panel can be closed and opened again. */
const typed = new Map<string, AutomationDraft>();
/** The card a proposal was shown by: a decision made in its panel tells that conversation too. */
const shownBy = new Map<string, string>();

/** Another node: what was typed and shown for the last one means nothing here. */
export const dropProposals = (): void => {
  typed.clear();
  shownBy.clear();
};

// ── reading ─────────────────────────────────────────────────────────────────

/** A proposal as the list of the node has it, else as the node says once it left the list. */
function useProposal(data: NodeData, id: string): Read<AutomationProposalView> {
  const api = useClient();
  const view = data.automations?.view;
  const listed = view?.proposals.find((p) => p.id === id);
  const [got, setGot] = useState<Read<AutomationProposalView>>({});
  const decided = got.value !== undefined && got.value.state !== "waits";
  useEffect(() => {
    if (view === undefined || listed !== undefined || decided) return;
    let gone = false;
    api.automationProposal(id).then(
      (value) => {
        if (!gone) setGot({ value });
      },
      (e: unknown) => {
        if (!gone) setGot({ error: messageOf(e) });
      },
    );
    return () => {
      gone = true;
    };
  }, [api, id, view, listed, decided]);
  return listed === undefined ? got : { value: listed };
}

// ── the parts ───────────────────────────────────────────────────────────────

const budgetWords = (facts: AutomationFacts): string =>
  [
    ...(facts.budget_start === undefined ? [] : [`${moneyWords(facts.budget_start)} a start`]),
    ...(facts.budget_day === undefined ? [] : [`${moneyWords(facts.budget_day)} a day`]),
  ].join(", ") || "None";

function Facts(props: { facts: AutomationFacts }) {
  const { facts } = props;
  return (
    <dl class="au-dl">
      <dt>When</dt>
      <dd>
        {facts.when.join("; ") || "No schedule"}
        {zoneNote(facts.time_zone)}
      </dd>
      <dt>Starts</dt>
      <dd>{facts.skill ?? "Prompt"}</dd>
      <dt>Who</dt>
      <dd>
        <span class={`au-badge${facts.as === "manager" ? " mgr" : ""}`}>
          {facts.as === "manager" ? "Manager" : "Worker"}
        </span>{" "}
        {facts.project ?? "All projects"}
      </dd>
      <dt>Budget</dt>
      <dd>{budgetWords(facts)}</dd>
    </dl>
  );
}

/** Two long texts cut to their heads may look the same: that they differ is said, and the form shows where. */
const isText = (field: AutomationChange["field"]): boolean =>
  field === "prompt" || field === "arguments";

function Changes(props: { changes: readonly AutomationChange[]; below?: true }) {
  if (props.changes.length === 0) return <p class="ws-faint">Nothing changes any more</p>;
  return (
    <dl class="au-dl au-changes">
      {props.changes.map((c) => (
        <div key={c.field} data-field={c.field}>
          <dt>{FIELD_WORDS[c.field] ?? c.field}</dt>
          <dd>
            {isText(c.field) && (props.below === true || c.was?.endsWith("…") === true) ? (
              <>
                <b>{c.becomes === undefined ? "Removed" : "Changed"}</b>
                {props.below === undefined || c.becomes === undefined ? "" : ", highlighted below"}
              </>
            ) : (
              <>
                <del>{c.was ?? "none"}</del> <span aria-hidden="true">→</span>{" "}
                <b>{c.becomes ?? "none"}</b>
              </>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Why it can only be discarded, or not even that. */
function closedWords(p: AutomationProposalView): string | undefined {
  switch (p.state) {
    case "waits":
      return p.blocked;
    case "outdated":
      return p.gone === true ? GONE_WORDS : OUTDATED_WORDS;
    case "replaced":
      return REPLACED_WORDS;
    default:
      return undefined;
  }
}

/** Accepting and discarding, the same from the card and from the panel. */
function useDecide(data: NodeData, id: string, done: (p: AutomationProposalDetail) => void) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const act = async (work: () => Promise<AutomationProposalDetail>) => {
    setBusy(true);
    setError(undefined);
    try {
      const decided = await work();
      typed.delete(id);
      await data.refreshAutomations();
      done(decided);
    } catch (e) {
      setError(messageOf(e));
      // It may have been decided or replaced elsewhere: the list says so.
      await data.refreshAutomations();
    } finally {
      setBusy(false);
    }
  };
  const via = () => {
    const from = shownBy.get(id);
    return from === undefined ? {} : { via: from };
  };
  return {
    busy,
    error,
    accept: (input: { spec?: ReturnType<typeof specOfDraft>; enabled?: boolean }) =>
      act(() => api.acceptAutomationProposal(id, { ...input, ...via() })),
    discard: () => act(() => api.discardAutomationProposal(id, shownBy.get(id))),
  };
}

const NO_SANDBOX = "Agents of this node run in no sandbox: this one can change anything you can.";

// ── the card of a proposal ──────────────────────────────────────────────────

const CARD_TITLES: Record<AutomationProposalView["kind"], string> = {
  create: "Automation proposed",
  change: "Automation change proposed",
  delete: "Delete an automation",
  enable: "Turn on an automation",
  disable: "Turn off an automation",
};
const DONE_WORDS: Record<AutomationProposalView["kind"], string> = {
  create: "Accepted",
  change: "Accepted: it works from the next start",
  delete: "Deleted",
  enable: "Turned on",
  disable: "Turned off",
};

/** `ui://kodel/automation-proposal`: the proposal in a few words, and the way to read and decide it. */
export function AutomationProposalCard(props: CardProps) {
  const snap = props.show.snapshot as CardSnapshot<"show_automation_proposal">;
  const via = useContext(CardVia);
  useEffect(() => {
    if (via !== undefined) shownBy.set(snap.id, via);
  }, [snap.id, via]);
  const { changes, ...rest } = snap;
  const shown = {
    ...rest,
    // The snapshot is kodel's own: its fields are those of the form.
    ...(changes === undefined ? {} : { changes: changes as AutomationProposalView["changes"] }),
  };
  return <ProposalBody shown={shown} data={props.data} uri={props.show.uri} />;
}

/** A proposal as a card: in a conversation, and in the settings' list of proposals. */
export function ProposalBody(props: {
  shown: Pick<AutomationProposalView, "id" | "kind" | "name" | "reason" | "facts" | "changes">;
  data: NodeData;
  uri?: string;
}) {
  const { shown, data } = props;
  const read = useProposal(data, shown.id);
  const live = read.value;
  const decide = useDecide(data, shown.id, (p) =>
    data.notify(p.state === "accepted" ? DONE_WORDS[p.kind] : "Discarded", true),
  );
  const badge = live === undefined ? undefined : proposalBadge(live);
  const open = live?.state === "waits" || live?.state === "outdated";
  const form = shown.kind === "create" || shown.kind === "change";
  const why = live === undefined ? read.error : closedWords(live);
  const facts = live?.facts ?? shown.facts;
  const changes = live?.changes ?? shown.changes;
  return (
    <section
      class={`uc uc-automation ${open ? "waiting" : "decided"}`}
      data-ui={props.uri ?? "ui://kodel/automation-proposal"}
      data-proposal={shown.id}
      data-state={live?.state ?? ""}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span>{CARD_TITLES[shown.kind]}</span>
          <span class="ws-sp" />
          {badge === undefined ? null : <span class={`au-badge ${badge.tone}`}>{badge.text}</span>}
        </div>
        <h3 class="au-cardname">{live?.name ?? shown.name}</h3>
        {facts === undefined ? null : <Facts facts={facts} />}
        {shown.kind === "change" && changes !== undefined ? (
          <div>
            <div class="uc-lbl">What changes</div>
            <Changes changes={changes} />
          </div>
        ) : null}
        <div>
          <div class="uc-lbl">Why, in the manager's words</div>
          <div class="uc-words uc-pwords">{shown.reason}</div>
        </div>
        {decide.error === undefined ? null : <p class="ws-bad">{decide.error}</p>}
        <div class="uc-acts">
          <span class="au-why">{why ?? ""}</span>
          {live?.decision?.replaced_by === undefined ? null : (
            <a class="ws-btn" href={automationFormHash(live.decision.replaced_by)}>
              Open the new one
            </a>
          )}
          {live?.state === "accepted" && live.gone !== true && live.kind !== "delete" ? (
            <a class="ws-btn" href={automationHash(live.automation)}>
              Open
            </a>
          ) : null}
          {!open ? null : form ? (
            <a class="ws-btn primary" href={automationFormHash(shown.id)}>
              Review
            </a>
          ) : (
            <Simple view={live} data={data} decide={decide} />
          )}
        </div>
      </div>
    </section>
  );
}

/** Discard and Accept of a proposal that has no form: to delete one, to turn it on or off. */
function Simple(props: {
  view: AutomationProposalView;
  data: NodeData;
  decide: ReturnType<typeof useDecide>;
}) {
  const { view, data, decide } = props;
  const idle = decide.busy || !data.live;
  return (
    <>
      <button type="button" class="ws-btn" disabled={idle} onClick={() => void decide.discard()}>
        Discard
      </button>
      <button
        type="button"
        class="ws-btn primary"
        disabled={idle || view.state !== "waits" || view.blocked !== undefined}
        onClick={() => void decide.accept({})}
      >
        Accept
      </button>
    </>
  );
}

// ── the panel ───────────────────────────────────────────────────────────────

/** The panel of a proposal: why, what changes, the form as proposed, and the decision. */
export function ProposalPanel(props: { id: string; data: NodeData }) {
  const { id, data } = props;
  const api = useClient();
  const read = useAutomationRead(data, id, () => api.automationProposal(id));
  const ref = { kind: "automation-form", id } as const;
  const decide = useDecide(data, id, (p) => {
    data.notify(p.state === "accepted" ? DONE_WORDS[p.kind] : "Discarded", true);
    if (p.state === "accepted" && p.kind !== "delete") {
      goPanel(ref, { kind: "automation", id: p.automation });
      return;
    }
    goPanel(ref);
    if (p.state === "accepted") goPanel({ kind: "automation", id: p.automation });
  });
  const p = read.value;
  if (p === undefined) {
    return (
      <div class="ws-wbody">
        <p class={read.error === undefined ? "ws-faint" : "ws-bad"}>{read.error ?? "Loading…"}</p>
      </div>
    );
  }
  const newer = p.decision?.replaced_by;
  const badge = proposalBadge(p);
  const head = (
    <>
      <div class="au-title">
        <h2>{PROPOSAL_TITLES[p.kind]}</h2>
        <span class={`au-badge ${badge.tone}`}>{badge.text}</span>
      </div>
      {p.kind === "create" ? null : <p class="au-about">{p.name}</p>}
      <div class="uc-lbl">
        Why, in the {p.by.access === undefined ? "manager" : "client"}'s words
      </div>
      <div class="uc-words uc-pwords">{p.reason}</div>
      {p.state === "waits" ? null : closedWords(p) === undefined ? null : (
        <div class="au-notice" id={`${FORM}-closed`}>
          <b>{closedWords(p)}</b>
          {newer === undefined ? null : (
            <div class="au-acts">
              <button
                type="button"
                class="ws-btn"
                onClick={() => goPanel(ref, { kind: "automation-form", id: newer })}
              >
                Open the new one
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
  if (p.state === "waits" && p.spec !== undefined) {
    return (
      <ProposalForm key={id} proposal={p} spec={p.spec} data={data} decide={decide} head={head} />
    );
  }
  const open = p.state === "waits" || p.state === "outdated";
  return (
    <>
      <div class="ws-wbody au-form" id={FORM} data-proposal={id}>
        {head}
        {p.facts === undefined ? null : <Facts facts={p.facts} />}
        {p.kind === "enable" && p.facts?.as === "worker" && data.automations?.view.no_sandbox ? (
          <p class="au-warn">{NO_SANDBOX}</p>
        ) : null}
      </div>
      {open ? (
        <div class="au-foot">
          <span class={`au-why${decide.error === undefined ? "" : " ws-bad"}`} role="status">
            {decide.error ?? (data.live ? (p.blocked ?? "") : "No connection")}
          </span>
          <Simple view={p} data={data} decide={decide} />
        </div>
      ) : null}
    </>
  );
}

function ProposalForm(props: {
  proposal: AutomationProposalDetail;
  spec: NonNullable<AutomationProposalDetail["spec"]>;
  data: NodeData;
  decide: ReturnType<typeof useDecide>;
  head: preact.ComponentChildren;
}) {
  const { proposal: p, data, decide } = props;
  const zone = browserZone();
  // What was proposed never changes under its id: read once.
  const proposed = useMemo(() => draftOfSpec(props.spec, zone), [p.id]);
  const was = useMemo(() => (p.was === undefined ? undefined : draftOfSpec(p.was, zone)), [p.was]);
  const [, redraw] = useState(0);
  const d = typed.get(p.id) ?? proposed;
  const set = (change: (draft: AutomationDraft) => AutomationDraft) => {
    typed.set(p.id, change(typed.get(p.id) ?? proposed));
    redraw((n) => n + 1);
  };
  const engines = useEngines(d.as, d.project);
  const on = runsOnOf(engines, d);
  const create = p.kind === "create";
  const changes = p.was === undefined ? [] : draftChanges(p.was, d);
  // Kept off, a new one may name a time that passed; a change may leave one that did.
  const problem =
    draftProblem(d, data.now, create ? d : was) ??
    modelProblem(engines, on) ??
    (!create && changes.length === 0 ? "Nothing changes any more" : undefined);
  const stopped = decide.busy ? "Saving…" : !data.live ? "No connection" : (p.blocked ?? problem);
  const onProblem = stopped ?? (create ? draftProblem(d, data.now) : undefined);
  // What is shown is what is saved, as in the form of an automation; what a change leaves to the node stays left.
  const spec = () => specOfDraft(create || d.engine !== "" ? { ...d, ...on } : d);
  const unsafe =
    d.as === "worker" &&
    data.automations?.view.no_sandbox === true &&
    (create || p.enabled === true);
  return (
    <>
      <div class="ws-wbody au-form" id={FORM} data-proposal={p.id}>
        {props.head}
        {create ? null : (
          <div id={`${FORM}-changes`}>
            <h3 class="au-h">What changes</h3>
            <Changes changes={changes} below />
          </div>
        )}
        <FormFields
          pre={FORM}
          draft={d}
          data={data}
          engines={engines}
          set={set}
          {...(was === undefined ? {} : { marks: (key) => fieldMark(was, proposed, d, key) })}
        />
        {unsafe ? <p class="au-warn">{NO_SANDBOX}</p> : null}
      </div>
      <div class="au-foot">
        <button
          type="button"
          class="ws-btn"
          id={`${FORM}-discard`}
          disabled={decide.busy || !data.live}
          onClick={() => void decide.discard()}
        >
          Discard
        </button>
        <span
          class={`au-why${decide.error === undefined ? "" : " ws-bad"}`}
          id={`${FORM}-why`}
          role="status"
        >
          {decide.error ?? onProblem}
        </span>
        {create ? (
          <button
            type="button"
            class="ws-btn"
            id={`${FORM}-off`}
            disabled={stopped !== undefined}
            onClick={() => void decide.accept({ spec: spec(), enabled: false })}
          >
            Accept, keep off
          </button>
        ) : null}
        <button
          type="button"
          class="ws-btn primary"
          id={`${FORM}-accept`}
          disabled={onProblem !== undefined}
          onClick={() => void decide.accept({ spec: spec(), ...(create ? { enabled: true } : {}) })}
        >
          {create ? "Accept and turn on" : "Accept"}
        </button>
      </div>
    </>
  );
}

// ── where they wait ─────────────────────────────────────────────────────────

/** The rows of Waiting for you. */
export function ProposalRow(props: { proposal: AutomationProposalView }) {
  const { proposal: p } = props;
  return (
    <div class="au-todo" data-proposal={p.id}>
      <span class="au-dot" aria-hidden="true" />
      <div>
        <b>{p.name}</b>
        <p>{proposalWords(p)}</p>
      </div>
      <a class="ws-btn" href={automationFormHash(p.id)} aria-label={`Review ${p.name}`}>
        Review
      </a>
    </div>
  );
}

// ── the card of an automation ───────────────────────────────────────────────

/** `ui://kodel/automation`: an automation as it is now, and Run now, which only the person presses. */
export function AutomationCard(props: CardProps) {
  const { data } = props;
  const api = useClient();
  const snap = props.show.snapshot as CardSnapshot<"show_automation">;
  const view = data.automations?.view;
  const a = view?.automations.find((x) => x.id === snap.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [started, setStarted] = useState<string | undefined>();
  const [again, setAgain] = useState(false);
  const facts =
    a === undefined || view === undefined ? snap.facts : automationFacts(a, view.time_zone);
  const gone = view !== undefined && a === undefined;
  const run = async () => {
    if (a === undefined) return;
    if (a.going !== undefined && !again) {
      setAgain(true);
      return;
    }
    setAgain(false);
    setBusy(true);
    setError(undefined);
    try {
      // The version on the card: one changed since is refused, and the card shows it as it is now.
      const start = await api.runAutomation(a.id, undefined, a.rev);
      setStarted(start.id);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      await data.refreshAutomations();
      setBusy(false);
    }
  };
  return (
    <section
      class={`uc uc-automation ${gone ? "decided" : ""}`}
      data-ui={props.show.uri}
      data-automation={snap.id}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span>Automation</span>
          <span class="ws-sp" />
          {gone ? (
            <span class="au-badge off">Deleted</span>
          ) : a === undefined ? null : (
            <span class={`au-badge ${a.enabled ? "done" : "off"}`}>{a.enabled ? "On" : "Off"}</span>
          )}
        </div>
        <h3 class="au-cardname">{a?.name ?? snap.name}</h3>
        <Facts facts={facts} />
        {error === undefined ? null : <p class="ws-bad">{error}</p>}
        <div class="uc-acts">
          <span class="au-why" role="status">
            {a?.problem ?? (again ? "It works now: start a second one?" : "")}
          </span>
          {gone ? null : (
            <a
              class="ws-btn"
              href={automationHash(snap.id, started)}
              data-start={started ?? undefined}
            >
              {started === undefined ? "Open" : "Open the start"}
            </a>
          )}
          {gone || started !== undefined ? null : (
            <button
              type="button"
              class="ws-btn primary"
              disabled={busy || a === undefined || a.problem !== undefined || !data.live}
              onClick={() => void run()}
            >
              {busy ? "Starting…" : again ? "Start a second one" : "Run now"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
