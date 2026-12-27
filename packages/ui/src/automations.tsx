/** @jsxImportSource preact */
/**
 * The automations of the node (`docs/automations.md`): their list in the centre, and in a panel one of them with its
 * history, one start with what it left, its form.
 */
import type {
  AutomationCreatedView,
  AutomationStartView,
  AutomationView,
} from "@kodel-ai/node-client";
import { useCallback, useEffect, useState } from "preact/hooks";
import { savingWords, useSaveArtifact } from "./artifact-screen";
import { sizeText } from "./attachments";
import { AutomationForm, useEngines } from "./automation-form";
import {
  messageOf,
  OutcomeBadge,
  StartMark,
  useAutomationRead,
  useStart,
} from "./automation-parts";
import { ProposalPanel, ProposalRow } from "./automation-proposal";
import {
  artifactHash,
  automationFormHash,
  automationHash,
  badgeOf,
  costWords,
  groupsOf,
  isProposalId,
  isShown,
  KIND_WORDS,
  leftWords,
  lineOf,
  MARK_WORDS,
  markOf,
  modelLabel,
  momentWords,
  moneyWords,
  monthWords,
  nextWords,
  PROPOSAL_TITLES,
  pastWords,
  pausedWords,
  runsOnOf,
  runsOnWords,
  sessionHash,
  startsWords,
  startTime,
  workWords,
  zoneNote,
  zoneOf,
} from "./automations-model";
import { useClient } from "./context";
import { readDraft } from "./draft-store";
import { COMPOSER_DRAFT, openComposer } from "./home";
import { Icon, type IconName } from "./icons";
import type { NodeData } from "./node-data";
import { openSkillProposal } from "./skill-proposal";
import { Modal, Switch } from "./ui";
import {
  nodeSettingsHash,
  type ProjectFilter,
  pluginProposalHash,
  proposalHash,
  taskHash,
  type WinRef,
  workHash,
} from "./workspace-model";

/** The automations with a result nobody read, for the left column. */
export const freshAutomations = (data: NodeData, filter: ProjectFilter): number =>
  (data.automations?.view.automations ?? []).filter(
    (a) => a.fresh > 0 && (filter.all || (a.run.project?.id ?? filter.project) === filter.project),
  ).length;

/** The words of a panel of an automation, for its tab. */
export function automationTitle(data: NodeData, ref: WinRef): string {
  const [id = "", start] = ref.id.split("/");
  const view = data.automations?.view;
  if (isProposalId(id)) {
    const kind = view?.proposals.find((p) => p.id === id)?.kind;
    return kind === undefined ? "Proposal" : PROPOSAL_TITLES[kind];
  }
  if (ref.kind === "automation-form") return id === "new" ? "New automation" : "Edit automation";
  const automation = view?.automations.find((a) => a.id === id);
  if (ref.kind === "automation" || start === undefined) return automation?.name ?? "Automation";
  const at = automation?.recent.find((s) => s.id === start);
  return at === undefined ? "Start" : pastWords(startTime(at), zoneOf(view, id), data.now);
}

// ── turning on and off ──────────────────────────────────────────────────────

/** The switch of an automation; on a node without a sandbox turning it on says what that means first. */
function OnOff(props: { automation: AutomationView; data: NodeData }) {
  const { automation: a, data } = props;
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const turn = async (on: boolean) => {
    setAsking(false);
    setBusy(true);
    try {
      await api.enableAutomation(a.id, on);
      await data.refreshAutomations();
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  const close = useCallback(() => setAsking(false), []);
  return (
    <span class="au-switch">
      <Switch
        checked={a.enabled}
        label={a.name}
        disabled={busy || !data.live}
        {...(data.live ? {} : { title: "No connection" })}
        onChange={(on) => {
          if (on && a.run.as === "worker" && a.no_sandbox === true) setAsking(true);
          else void turn(on);
        }}
      />
      {asking ? (
        <Modal
          title={`Turn on ${a.name}?`}
          onClose={close}
          actions={
            <>
              <button type="button" class="btn" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                class="btn primary"
                id="ws-automation-on"
                onClick={() => void turn(true)}
              >
                Turn on
              </button>
            </>
          }
        >
          <p>Agents of this node run in no sandbox: this one can change anything you can.</p>
        </Modal>
      ) : null}
    </span>
  );
}

function RoleBadge(props: { as: "worker" | "manager" }) {
  return (
    <span class={`au-badge${props.as === "manager" ? " mgr" : ""}`}>
      {props.as === "manager" ? "Manager" : "Worker"}
    </span>
  );
}

function StateBadge(props: { automation: AutomationView }) {
  const badge = badgeOf(props.automation);
  return badge === undefined ? null : <span class={`au-badge ${badge.tone}`}>{badge.text}</span>;
}

/** Goes to the start of a conversation with the manager, its words begun: the person says the rest there. */
function AskButton(props: { data: NodeData; about?: AutomationView }) {
  const { about } = props;
  // A node with no manager sessions has nobody to ask.
  if (props.data.managers === null) return null;
  const ask = () => {
    const words = about === undefined ? "" : `Why does "${about.name}" (${about.id}) fail? `;
    // What was typed there before is not lost.
    const old = (readDraft<string>(COMPOSER_DRAFT) ?? "").replace(/^\/kodel-automation\s*/, "");
    openComposer(`/kodel-automation ${old.includes(words) ? "" : words}${old}`);
  };
  return (
    <button
      type="button"
      class="ws-btn"
      id={about === undefined ? "ws-automation-ask" : "ws-automation-ask-why"}
      onClick={ask}
    >
      Ask the manager
    </button>
  );
}

// ── the list ────────────────────────────────────────────────────────────────

function Row(props: { automation: AutomationView; data: NodeData }) {
  const { automation: a, data } = props;
  const next = nextWords(a, data.now);
  return (
    <article class={`au-row${a.enabled ? "" : " off"}`} data-automation={a.id}>
      <div class="au-name">
        <h3>
          <a class="au-open" href={automationHash(a.id)}>
            {a.name}
          </a>
        </h3>
        <div class="au-labels">
          <RoleBadge as={a.run.as} />
          <StateBadge automation={a} />
        </div>
      </div>
      <div class={`au-next${next.quiet ? " ws-faint" : ""}`}>
        {next.text}
        {next.note === undefined ? null : <small>{next.note}</small>}
      </div>
      <span class="au-marks">
        {a.recent.length === 0 ? (
          <span class="ws-faint">None yet</span>
        ) : (
          a.recent.slice(0, 5).map((s) => <StartMark key={s.id} mark={markOf(s)} />)
        )}
      </span>
      <div class="au-num">{monthWords(a)}</div>
      <OnOff automation={a} data={data} />
    </article>
  );
}

export function AutomationsScreen(props: { data: NodeData; filter: ProjectFilter }) {
  const { data } = props;
  const got = data.automations;
  const head = (
    <header class="ws-head">
      <h1>Automations</h1>
      <span class="ws-sp" />
      {got ? (
        <>
          <AskButton data={data} />
          <a class="ws-btn primary" id="ws-automation-new" href={automationFormHash()}>
            New automation
          </a>
        </>
      ) : null}
    </header>
  );
  const { waiting, proposals, groups } = groupsOf(
    got?.view.automations ?? [],
    props.filter,
    got?.view.proposals,
  );
  const problems = got?.view.problems ?? [];
  return (
    <div class="ws-view au" id="ws-automations-view">
      {head}
      {got && !data.live ? (
        <div class="au-offline" role="status">
          No connection to the node. This is the list from{" "}
          {new Date(got.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}, nothing
          can be changed.
        </div>
      ) : null}
      <div class="au-scroll">
        {got === undefined ? (
          <div class="au-col" aria-busy="true">
            {["38%", "30%", "42%", "34%"].map((width) => (
              <div class="au-row" key={width}>
                <span class="ws-skel" style={{ width }} />
              </div>
            ))}
          </div>
        ) : got === null ? (
          <p class="ws-soon">This node has no automations.</p>
        ) : groups.length + proposals.length + problems.length === 0 ? (
          <div class="au-empty" id="ws-automations-empty">
            <h2>No automations yet</h2>
            <p>Work kodel starts by itself, on a schedule.</p>
            <a class="ws-btn primary" href={automationFormHash()}>
              New automation
            </a>
          </div>
        ) : (
          <div class="au-col">
            {waiting.length + proposals.length + problems.length > 0 ? (
              <section id="ws-automations-waiting">
                <h2 class="au-h">Waiting for you</h2>
                <div class="au-group wants">
                  {proposals.map((p) => (
                    <ProposalRow key={p.id} proposal={p} />
                  ))}
                  {waiting.map((w) => (
                    <div class="au-todo" key={w.automation.id}>
                      <StartMark mark={w.start === undefined ? "failed" : "no_result"} />
                      <div>
                        <b>{w.automation.name}</b>
                        <p>{w.why}</p>
                      </div>
                      <a
                        class="ws-btn"
                        href={
                          w.button === "Fix"
                            ? automationFormHash(w.automation.id)
                            : automationHash(w.automation.id, w.start)
                        }
                        aria-label={`${w.button} ${w.automation.name}`}
                      >
                        {w.button}
                      </a>
                    </div>
                  ))}
                  {problems.map((p) => (
                    <div class="au-todo" key={p.id}>
                      <StartMark mark="failed" />
                      <div>
                        <b>{p.id}</b>
                        <p>{p.why}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
            {groups.map((g) => (
              <section key={g.project ?? ""} data-group={g.project ?? ""}>
                <div class="au-ghead">
                  <h2 class="au-h">
                    {g.project ?? "All projects"} <span>{g.automations.length}</span>
                  </h2>
                  <span>Next start</span>
                  <span>Recent</span>
                  <span class="au-num">This month</span>
                  <span />
                </div>
                <div class="au-group">
                  {g.automations.map((a) => (
                    <Row key={a.id} automation={a} data={data} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── the panels ──────────────────────────────────────────────────────────────

export function AutomationPanel(props: { at: WinRef; data: NodeData }) {
  const { at, data } = props;
  const [id = "", start = ""] = at.id.split("/");
  switch (at.kind) {
    case "automation-form":
      return isProposalId(id) ? (
        <ProposalPanel id={id} data={data} />
      ) : (
        <AutomationForm id={id} data={data} />
      );
    case "automation-start":
      return <StartPanel id={id} start={start} data={data} />;
    default:
      return <OnePanel id={id} data={data} />;
  }
}

/** One line of the history. */
/** A start, named as its session is in the left column; its result in one line, whole in its panel. */
function HistoryRow(props: {
  start: AutomationStartView;
  name: string;
  zone: string;
  now: number;
}) {
  const { start: s, name, zone, now } = props;
  const line = lineOf(s);
  const mark = markOf(s);
  const left = leftWords(s.counts);
  const cost = costWords(s);
  const facts = [
    pastWords(startTime(s), zone, now),
    MARK_WORDS[mark],
    ...(cost !== undefined
      ? [cost]
      : s.work_ms !== undefined && s.work_ms > 0
        ? [workWords(s.work_ms)]
        : []),
  ];
  return (
    <div class="au-fire" data-start={s.id} data-outcome={mark}>
      <a href={automationHash(s.automation, s.id)}>
        <StartMark mark={mark} />
        <span>
          <span class={`au-line${s.fresh === true ? " fresh" : ""}`}>{name}</span>
          <span class="au-result" title={line}>
            {line}
          </span>
          <span class="au-facts">{facts.join(" · ")}</span>
          {left.length > 0 ? <span class="au-left">{left.join(" · ")}</span> : null}
        </span>
      </a>
      {s.session === undefined ? null : (
        <a
          class="ws-btn"
          href={sessionHash(s.session)}
          aria-label={`Session, ${pastWords(startTime(s), zone, now)}`}
        >
          Session
        </a>
      )}
    </div>
  );
}

function OnePanel(props: { id: string; data: NodeData }) {
  const { id, data } = props;
  const api = useClient();
  const read = useAutomationRead(data, id, () => api.automation(id));
  const [older, setOlder] = useState<{ starts: AutomationStartView[]; more: boolean }>();
  const [busy, setBusy] = useState(false);
  const a = data.automations?.view.automations.find((x) => x.id === id) ?? read.value?.automation;
  const engines = useEngines(a?.run.as ?? "worker", a?.run.project?.id ?? "");
  if (a === undefined) {
    return (
      <div class="ws-wbody">
        <p class={read.error === undefined ? "ws-faint" : "ws-bad"}>{read.error ?? "Loading…"}</p>
      </div>
    );
  }
  const first = read.value?.starts ?? a.recent;
  const starts = [
    ...first,
    ...(older?.starts ?? []).filter((s) => !first.some((f) => f.id === s.id)),
  ];
  const more = older?.more ?? read.value?.more === true;
  const zone = a.time_zone;
  const last = a.recent.find((s) => s.session !== undefined);
  const next = nextWords(a, data.now);
  const blocked = a.problem !== undefined;
  const on = runsOnOf(engines, a.run);
  const day = a.limits.budget_day;
  const showOlder = async () => {
    const oldest = starts.at(-1);
    if (oldest === undefined) return;
    setBusy(true);
    try {
      const got = await api.automation(id, oldest.id);
      setOlder((old) => ({
        starts: [...(old?.starts ?? []), ...got.starts],
        more: got.more === true,
      }));
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div class="ws-wbody" id="ws-automation" data-automation={id}>
        <div class="au-title">
          <h2>{a.name}</h2>
          <span class="au-onoff">
            {a.enabled ? "On" : "Off"}
            <OnOff automation={a} data={data} />
          </span>
        </div>
        {a.paused !== undefined ? (
          <div class="au-notice bad" id="ws-automation-paused">
            <b>{pausedWords(a.paused.failures)}</b>
            <p>Open the last session to see why, change the automation, then turn it on again.</p>
            <div class="au-acts">
              {last?.session === undefined ? null : (
                <a class="ws-btn" href={sessionHash(last.session)}>
                  Open last session
                </a>
              )}
              <AskButton data={data} about={a} />
            </div>
          </div>
        ) : null}
        {blocked ? (
          <div class="au-notice bad" id="ws-automation-blocked">
            <b>Cannot start</b>
            <p>{a.problem}</p>
          </div>
        ) : null}
        <div class="au-labels">
          <RoleBadge as={a.run.as} />
          <StateBadge automation={a} />
        </div>
        <dl class="au-dl">
          <dt>When</dt>
          <dd>
            {a.when.join("; ")}
            {zoneNote(zone)}
          </dd>
          <dt>Starts</dt>
          <dd>
            {startsWords(a.run)}
            {a.run.arguments === undefined ? "" : ` ${a.run.arguments}`}
          </dd>
          <dt>Project</dt>
          <dd>{a.run.project?.id ?? "All projects"}</dd>
          <dt>Runs on</dt>
          <dd>{runsOnWords({ ...on, model: modelLabel(engines, on), effort: a.run.effort })}</dd>
          <dt>Next</dt>
          <dd>
            {next.text}
            {next.note === undefined ? "" : `. ${next.note}`}
          </dd>
          <dt>This month</dt>
          <dd>
            {monthWords(a)}
            {day === undefined ? "" : `, at most ${moneyWords(day)} a day`}
          </dd>
        </dl>
        <h3 class="au-h">History</h3>
        {starts.length === 0 ? (
          <p class="ws-faint">It has not started yet.{blocked ? "" : " Try it with Run now."}</p>
        ) : (
          starts.map((s) => (
            <HistoryRow key={s.id} start={s} name={a.name} zone={zone} now={data.now} />
          ))
        )}
        {more ? (
          <button
            type="button"
            class="ws-btn au-more"
            disabled={busy}
            onClick={() => void showOlder()}
          >
            Show older
          </button>
        ) : null}
      </div>
      <div class="au-foot">
        <span class="au-why">{blocked ? "Cannot start" : ""}</span>
        <a class="ws-btn" id="ws-automation-edit" href={automationFormHash(id)}>
          Edit
        </a>
        <RunButton
          id={id}
          going={a.going !== undefined}
          data={data}
          button="ws-automation-run"
          words="Run now"
          primary
          disabled={blocked}
        />
      </div>
    </>
  );
}

/** Starts it at once and opens the start; it asks first only when that makes two of them. */
function RunButton(props: {
  id: string;
  /** Another start of it works or waits now. */
  going: boolean;
  data: NodeData;
  button: string;
  words: string;
  primary?: boolean;
  disabled?: boolean;
}) {
  const { id, data, button, words } = props;
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const close = useCallback(() => setAsking(false), []);
  const run = async () => {
    setAsking(false);
    setBusy(true);
    try {
      const start = await api.runAutomation(id);
      await data.refreshAutomations();
      window.location.hash = automationHash(id, start.id);
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        class={`ws-btn${props.primary === true ? " primary" : ""}`}
        id={button}
        disabled={busy || props.disabled === true || !data.live}
        onClick={() => (props.going ? setAsking(true) : void run())}
      >
        {busy ? "Starting…" : words}
      </button>
      {asking ? (
        <Modal
          title="Start a second one?"
          onClose={close}
          actions={
            <>
              <button type="button" class="btn" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                class="btn primary"
                id={`${button}-go`}
                onClick={() => void run()}
              >
                Start
              </button>
            </>
          }
        >
          <p>One is running now.</p>
        </Modal>
      ) : null}
    </>
  );
}

// ── a start ─────────────────────────────────────────────────────────────────

const CREATED: Record<AutomationCreatedView["kind"], { word: string; icon: IconName }> = {
  task: { word: "Task", icon: "tasks" },
  run: { word: "Run", icon: "route" },
  pipeline: { word: "Pipeline change", icon: "route" },
  skill: { word: "Skill", icon: "code" },
  plugin: { word: "Plugin", icon: "code" },
  settings: { word: "Settings change", icon: "gear" },
};

const createdHash = (c: AutomationCreatedView): string | undefined => {
  switch (c.kind) {
    case "task":
      return taskHash(c.id, c.project);
    case "run":
      return c.project === undefined ? undefined : workHash(c.project, c.id);
    case "pipeline":
      return c.project === undefined ? undefined : proposalHash(c.project, c.id);
    case "plugin":
      return pluginProposalHash(c.id);
    case "settings":
      return nodeSettingsHash("proposals");
    case "skill":
      return undefined;
  }
};

const stateWords = (state: string): string =>
  state === "waits" ? "Waiting for you" : state === "decided" ? "Decided" : state;

function Created(props: { made: AutomationCreatedView }) {
  const { made: c } = props;
  const inner = (
    <>
      <Icon name={CREATED[c.kind].icon} size={17} />
      <span>
        <b>{c.kind === "task" ? [c.id, c.title].filter(Boolean).join(" · ") : (c.title ?? c.id)}</b>
        <small>
          {CREATED[c.kind].word}
          {c.project === undefined ? "" : ` in ${c.project}`}
        </small>
      </span>
      {c.state === undefined ? null : (
        <span class={`au-badge${c.state === "waits" ? " wait" : ""}`}>{stateWords(c.state)}</span>
      )}
    </>
  );
  const href = createdHash(c);
  return href === undefined ? (
    <button type="button" class="au-made" onClick={() => openSkillProposal(c.id)}>
      {inner}
    </button>
  ) : (
    <a class="au-made" href={href}>
      {inner}
    </a>
  );
}

function StartPanel(props: { id: string; start: string; data: NodeData }) {
  const { id, data } = props;
  const api = useClient();
  const read = useStart(data, id, props.start);
  const saver = useSaveArtifact();
  const [busy, setBusy] = useState(false);
  const [here, setHere] = useState(location.hash);
  useEffect(() => {
    const on = () => setHere(location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const s = read.value;
  if (s === undefined) {
    return (
      <div class="ws-wbody">
        <p class={read.error === undefined ? "ws-faint" : "ws-bad"}>{read.error ?? "Loading…"}</p>
      </div>
    );
  }
  const zone = zoneOf(data.automations?.view, id);
  const mark = markOf(s);
  const going = s.state !== "closed";
  const automation = data.automations?.view.automations.find((a) => a.id === id);
  const act = async (what: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await what();
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  // The agent's words when it gave any; what kodel did is said in kodel's.
  const [lead, note] =
    mark === "running"
      ? ["Working", "The result appears here when it ends."]
      : mark === "queued"
        ? [lineOf(s), undefined]
        : mark === "skipped"
          ? ["It did not start", s.reason]
          : mark === "no_result"
            ? [
                "The agent ended without a result",
                [s.reason, "Open the session to see what it did."].filter(Boolean).join(" "),
              ]
            : s.summary !== undefined
              ? [s.summary, "The agent's words, not checked by kodel"]
              : [
                  lineOf(s),
                  s.session === undefined
                    ? "Stopped by kodel."
                    : "Stopped by kodel. What the agent did until then is in the session.",
                ];
  const facts = [
    s.work_ms === undefined || s.work_ms === 0 ? undefined : workWords(s.work_ms),
    costWords(s),
  ].filter((w) => w !== undefined);
  const files = [...s.artifacts].sort(
    (a, b) => Number(b.name === s.main) - Number(a.name === s.main) || a.at - b.at,
  );
  const trigger = s.by.kind === "trigger" ? s.by : undefined;
  return (
    <>
      <div class="ws-wbody" id="ws-automation-start" data-start={s.id} data-outcome={mark}>
        <div class="au-labels">
          <OutcomeBadge start={s} />
          <span class="ws-faint">
            {[...facts, ...(zoneNote(zone) === "" ? [] : [zone])].join(" · ")}
          </span>
        </div>
        <p class="au-lead">{lead}</p>
        {note === undefined ? null : (
          <p class="ws-faint">{s.outcome === "stopped" && s.reason !== undefined ? "" : note}</p>
        )}
        {s.summary !== undefined && s.reason !== undefined && s.outcome !== "skipped" ? (
          <p class="ws-faint">{s.reason}</p>
        ) : null}
        {files.length > 0 ? (
          <section id="ws-start-artifacts">
            <h3 class="au-h">Artifacts</h3>
            {files.map((f) => {
              const inner = (
                <>
                  <Icon name="attach" size={17} />
                  <span>
                    <b>{f.name}</b>
                    <small>
                      {KIND_WORDS[f.kind]} · {sizeText(f.bytes)}
                    </small>
                  </span>
                  {f.name === s.main && files.length > 1 ? (
                    <span class="au-badge">Main</span>
                  ) : null}
                </>
              );
              const href = artifactHash(id, s.id, f.id);
              return isShown(f.kind) ? (
                <a
                  key={f.id}
                  class={`au-made${here === href ? " on" : ""}`}
                  href={href}
                  data-artifact={f.id}
                  {...(here === href ? { "aria-current": "true" as const } : {})}
                >
                  {inner}
                </a>
              ) : (
                <div key={f.id} class="au-made" data-artifact={f.id}>
                  {inner}
                  <button
                    type="button"
                    class="ws-btn"
                    aria-label={`Download ${f.name}`}
                    disabled={saver.saving !== undefined}
                    onClick={() =>
                      void saver.save({
                        automation: id,
                        start: s.id,
                        file: f,
                        version: f.version,
                        bytes: f.bytes,
                      })
                    }
                  >
                    {saver.saving === f.id ? savingWords(saver.share) : "Download"}
                  </button>
                </div>
              );
            })}
            {saver.error === undefined ? null : <p class="ws-bad">{saver.error}</p>}
          </section>
        ) : null}
        {s.created.length + s.links.length > 0 || s.changes !== undefined ? (
          <section id="ws-start-created">
            <h3 class="au-h">Created</h3>
            {s.created.map((c) => (
              <Created key={`${c.kind}:${c.project ?? ""}:${c.id}`} made={c} />
            ))}
            {s.changes === undefined || s.branch === undefined ? null : (
              <div class="au-made">
                <Icon name="branch" size={17} />
                <span>
                  <b>{s.branch}</b>
                  <small>
                    {s.changes.files} {s.changes.files === 1 ? "file" : "files"}, +{s.changes.added}{" "}
                    −{s.changes.removed}
                  </small>
                </span>
              </div>
            )}
            {s.links.map((l) => (
              <a
                key={l.url}
                class="au-made"
                href={l.url}
                target="_blank"
                rel="noopener noreferrer"
                title={l.url}
              >
                <Icon name="globe" size={17} />
                <span>
                  <b>{l.title}</b>
                  <small>{l.url}. Named by the agent</small>
                </span>
              </a>
            ))}
          </section>
        ) : null}
        <details class="au-how">
          <summary>How it was started</summary>
          <dl class="au-dl">
            <dt>Started by</dt>
            <dd>
              {trigger === undefined
                ? "You"
                : `Schedule, for ${momentWords(trigger.planned, zone, data.now)}${trigger.late === true ? ". The node was off then" : ""}`}
              {s.joined !== undefined && s.joined > 0 ? `. ${s.joined} later joined it` : ""}
            </dd>
            <dt>Ran on</dt>
            <dd>
              {runsOnWords({
                engine: s.engine ?? s.run.engine,
                model: s.model ?? s.run.model,
                effort: s.run.effort,
              })}
            </dd>
            <dt>Limits</dt>
            <dd>
              {s.time_minutes} min{s.budget === undefined ? "" : `, ${moneyWords(s.budget)}`}
            </dd>
          </dl>
          <pre class="au-code wrap">{s.message}</pre>
        </details>
      </div>
      <div class="au-foot">
        <span class="au-why" />
        {going ? (
          <button
            type="button"
            class="ws-btn danger"
            id="ws-start-stop"
            disabled={busy || !data.live}
            onClick={() =>
              void act(() => api.stopAutomationStart(id, s.id).then(data.refreshAutomations))
            }
          >
            Stop
          </button>
        ) : automation === undefined ? null : (
          <RunButton
            id={id}
            going={automation.going !== undefined}
            data={data}
            button="ws-start-again"
            words="Run again"
            disabled={automation.problem !== undefined}
          />
        )}
        {s.session === undefined ? null : (
          <a class="ws-btn primary" id="ws-start-session" href={sessionHash(s.session)}>
            Open session
          </a>
        )}
      </div>
    </>
  );
}
