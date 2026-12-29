/** @jsxImportSource preact */
/**
 * The Queue of a project in the window (TASK-NBWQ, `docs/serve.md`, "The Queue"): the switches and numbers of the
 * lanes over Queue, Running and Waiting for me, the buttons that put a task in the Queue, pin it or hold it, and the
 * settings of Autostart and of the Dispatcher. Every change goes to the node (`POST /v1/projects/{id}/queue`, or the
 * project's settings for the limits); the board moves at the node's next look.
 */
import type { AutostartView, QueueChangeInput, QueueView, WorkerView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AnalyzerSection } from "./analyzer";
import { type Card, offersAutostart } from "./board-model";
import { useClient } from "./context";
import { Icon } from "./icons";
import { Picker } from "./picker";
import { type CardAct, cardItems, keyAct, type MenuItem, queueChangeOf } from "./queue-model";
import { InfoTip, SectionHead } from "./settings-frame";
import { sessionText, useOpenSession, useStart } from "./start";
import { Modal, Switch } from "./ui";
import { settingsHash } from "./workspace-model";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The Queue of a project, read again when the board's data changes (`tick`). */
export function useQueueView(
  project: string | undefined,
  tick: unknown,
): [QueueView | undefined, (view: QueueView) => void] {
  const api = useClient();
  const [view, setView] = useState<QueueView | undefined>(undefined);
  useEffect(() => {
    if (project === undefined) {
      setView(undefined);
      return;
    }
    let live = true;
    api
      .queue(project)
      .then((v) => live && setView(v))
      .catch(() => live && setView(undefined));
    return () => {
      live = false;
    };
  }, [project, tick]);
  return [view, setView];
}

/** A switch with its word beside it, for a lane: a lane has no room for a form's label, but a switch never goes unnamed. */
export function LaneSwitch(props: Parameters<typeof Switch>[0] & { word: string }) {
  const { word, ...rest } = props;
  return (
    <label class="ws-lane-sw" title={props.title} htmlFor={props.id}>
      <span class="ws-lane-swl">{word}</span>
      <Switch {...rest} />
    </label>
  );
}

/** The project's limits as its settings say them: `agents.max` (1 when not set) and `agents.max_open`. */
export interface ProjectLimits {
  max: number;
  max_open: number;
  /** `agents.max` as it is set, `null` when it is not: what a change of it is made from. */
  set_max: number | null;
}

/** The setting of the catalog each limit is (`docs/settings.md`). */
const LIMIT_SETTING = { max: "project.agents.max", max_open: "project.agents.max_open" } as const;

export function useProjectLimits(
  project: string | undefined,
  tick: unknown,
): ProjectLimits | undefined {
  const api = useClient();
  const [limits, setLimits] = useState<ProjectLimits | undefined>(undefined);
  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    api
      .projectSettings(project)
      .then((v) => {
        if (!live) return;
        const a = v.settings.agents;
        setLimits({ max: a.max ?? 1, max_open: a.max_open, set_max: a.max ?? null });
      })
      .catch(() => live && setLimits(undefined));
    return () => {
      live = false;
    };
  }, [project, tick]);
  return limits;
}

/** `N of M − +`: a limit of the project's agents, changed in its settings. */
function LimitControl(props: {
  id: string;
  project: string;
  used: number;
  limit: number;
  /** What the person saw it to be: a change is made from it. */
  from: number | null;
  field: "max" | "max_open";
  word: string;
  title: string;
  notify: (text: string, ok: boolean) => void;
}) {
  const api = useClient();
  const [asked, setAsked] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => setAsked(undefined), [props.limit]);
  const shown = asked ?? props.limit;
  const change = (by: number) => {
    const next = shown + by;
    if (next < 1 || next > 64) return;
    setBusy(true);
    setAsked(next);
    api
      .changeSettings({
        scope: "project",
        project: props.project,
        values: [{ setting: LIMIT_SETTING[props.field], from: props.from, to: next }],
      })
      .catch((e: unknown) => {
        setAsked(undefined);
        props.notify(`The limit could not be changed: ${messageOf(e)}`, false);
      })
      .finally(() => setBusy(false));
  };
  const over = props.used >= shown;
  return (
    <span class={`ws-limit${over ? " full" : ""}`} id={props.id} title={props.title}>
      {props.word === "" ? (
        <>/ {shown}</>
      ) : (
        <>
          <b>{props.used}</b> / {shown} {props.word}
        </>
      )}
      <span class="ws-limit-bs">
        <button
          type="button"
          class="ws-limit-b"
          aria-label={`Lower to ${shown - 1}`}
          title={`Lower to ${shown - 1}`}
          disabled={busy || shown <= 1}
          onClick={() => change(-1)}
        >
          −
        </button>
        <button
          type="button"
          class="ws-limit-b"
          aria-label={`Raise to ${shown + 1}`}
          title={`Raise to ${shown + 1}`}
          disabled={busy || shown >= 64}
          onClick={() => change(1)}
        >
          +
        </button>
      </span>
    </span>
  );
}

/** Beside the count of Running: the agents at work against `agents.max`. */
export function RunningLimit(props: {
  project: string | undefined;
  autostart: AutostartView | undefined;
  limits: ProjectLimits | undefined;
  notify: (text: string, ok: boolean) => void;
}) {
  const c = props.autostart?.counts;
  if (props.project === undefined || props.limits === undefined) return null;
  return (
    <LimitControl
      id="ws-limit-agents"
      project={props.project}
      used={c?.workers ?? 0}
      limit={props.limits.max}
      from={props.limits.set_max}
      field="max"
      word=""
      title="Agents of this project at work at once (agents.max). The sessions you start by hand count only when you set it."
      notify={props.notify}
    />
  );
}

/** Beside the count of Waiting for me: the runs open, at work and waiting together, against `agents.max_open`. */
export function WaitingLimit(props: {
  project: string | undefined;
  autostart: AutostartView | undefined;
  limits: ProjectLimits | undefined;
  notify: (text: string, ok: boolean) => void;
}) {
  const c = props.autostart?.counts;
  if (props.project === undefined || props.limits === undefined) return null;
  return (
    <LimitControl
      id="ws-limit-waiting"
      project={props.project}
      used={(c?.workers ?? 0) + (c?.waiting ?? 0)}
      limit={props.limits.max_open}
      from={props.limits.max_open}
      field="max_open"
      word="open"
      title="Runs open at once, in Running and Waiting for me together (agents.max_open): nothing new starts while this many are open."
      notify={props.notify}
    />
  );
}

/** A change of the Queue, with the window's words when it fails. */
function useChange(
  project: string,
  onView: (v: QueueView) => void,
  notify: (t: string, ok: boolean) => void,
) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const change = (what: string, body: QueueChangeInput) => {
    setBusy(true);
    api
      .changeQueue(body, project)
      .then(onView)
      .catch((e: unknown) => notify(`The queue could not ${what}: ${messageOf(e)}`, false))
      .finally(() => setBusy(false));
  };
  return { busy, change };
}

/** The switch of the Queue's lane: Autostart, and its settings, where it is said who chooses (the Dispatcher or the order). */
export function QueueLaneControls(props: {
  project: string;
  view: QueueView;
  onView: (view: QueueView) => void;
  notify: (text: string, ok: boolean) => void;
}) {
  const { view } = props;
  const { busy, change } = useChange(props.project, props.onView, props.notify);
  return (
    <>
      <LaneSwitch
        word="Auto"
        id="ws-autostart-on"
        label="Autostart"
        title={
          view.autostart.enabled ? "Stop refilling the Queue" : "Refill the Queue from the Backlog"
        }
        checked={view.autostart.enabled}
        disabled={busy}
        onChange={(enabled) => change("change Autostart", { autostart: { enabled } })}
      />
      <a
        class="ws-lane-ico"
        id="ws-queue-settings"
        href={settingsHash(props.project, "queue")}
        title="Autostart and the Dispatcher: settings"
        aria-label="Autostart and the Dispatcher: settings"
      >
        <Icon name="gear" size={14} />
      </a>
    </>
  );
}

/** The offer of Autostart under the Queue's title in a project just added, where it starts off (G-08). */
export function AutostartOffer(props: {
  project: string;
  view: QueueView;
  onView: (view: QueueView) => void;
  notify: (text: string, ok: boolean) => void;
}) {
  const { busy, change } = useChange(props.project, props.onView, props.notify);
  if (!offersAutostart(props.view)) return null;
  const answer = (enabled: boolean) => change("change Autostart", { autostart: { enabled } });
  return (
    <div class="ws-lane-offer" id="ws-autostart-offer">
      <span>Start ready tasks automatically?</span>
      <span class="ws-lane-offer-acts">
        <button
          type="button"
          class="ws-btn"
          id="ws-autostart-offer-on"
          disabled={busy}
          onClick={() => answer(true)}
        >
          Turn on
        </button>
        <button
          type="button"
          class="ws-lane-link"
          id="ws-autostart-offer-no"
          disabled={busy}
          onClick={() => answer(false)}
        >
          Not now
        </button>
      </span>
    </div>
  );
}

/** The Dispatcher's state under the Queue's title: its error and Retry, or its calls of the day. */
export function DispatcherLine(props: {
  project: string;
  view: QueueView;
  onView: (view: QueueView) => void;
  notify: (text: string, ok: boolean) => void;
}) {
  const { view } = props;
  const { busy, change } = useChange(props.project, props.onView, props.notify);
  if (!view.dispatcher.enabled || !view.autostart.enabled) return null;
  const error = view.state.last_error;
  if (error !== undefined && (view.state.failures > 0 || view.state.stopped)) {
    return (
      <span class="ws-lane-warn" id="ws-dispatcher-error" title={error}>
        The dispatcher cannot run: {error}
        {view.state.stopped ? (
          <button
            type="button"
            class="ws-lane-link"
            id="ws-dispatcher-retry"
            disabled={busy}
            onClick={() => change("retry", { retry: true })}
          >
            Retry
          </button>
        ) : null}
      </span>
    );
  }
  return view.calls.day === 0 ? null : (
    <span
      class="ws-faint"
      id="ws-dispatcher-calls"
      title="The Dispatcher's calls of the last 24 hours"
    >
      {view.calls.day} call{view.calls.day === 1 ? "" : "s"} today · $
      {view.calls.cost_usd.toFixed(2)}
    </span>
  );
}

/** The Backlog's lane: "Hold new tasks"; each held task says so on its card. */
export function BacklogHold(props: {
  project: string;
  view: QueueView;
  onView: (view: QueueView) => void;
  notify: (text: string, ok: boolean) => void;
}) {
  const { view } = props;
  const { busy, change } = useChange(props.project, props.onView, props.notify);
  const marks = Object.values(view.why_not);
  const auto = marks.filter((m) => m === "held: new task").length;
  const byYou = marks.filter((m) => m === "held by you" || m === "held by the manager").length;
  const afterRun = marks.filter((m) => m.startsWith("run ")).length;
  return (
    <LaneSwitch
      word="Hold new"
      id="ws-hold-new"
      label="Hold new tasks"
      title={
        view.record.hold_new
          ? "Release the tasks held as new; the ones you held stay held"
          : "Hold every task of the Backlog and every new one; you release the ones to do"
      }
      checked={view.record.hold_new}
      disabled={busy}
      onChange={(on) => {
        const sure = on
          ? globalThis.confirm?.(
              "This holds all tasks in the Backlog, and every new one. Autostart takes only the tasks you release.",
            )
          : globalThis.confirm?.(
              `This releases ${auto} tasks held as new. The ${byYou + afterRun} tasks held for another reason stay held.`,
            );
        if (sure === false) return;
        change("change Hold new tasks", { hold_new: on });
      }}
    />
  );
}

/** The card's actions by card, for a key pressed over it and a card dropped on a column (`cardAct`). */
const ACTS = new Map<string, (act: CardAct, via?: "key") => boolean>();

/** The id the actions of a card are known by: its project and its task. */
export const cardActId = (project: string, task: string) => `${project}\n${task}`;

/**
 * Does `act` to the card `id`, when the card can; false when it cannot (no such card, or not in its column). A start
 * asked by a key (`via`) is confirmed in the window first: one letter must not start a run by itself.
 */
export function cardAct(id: string, act: CardAct, via?: "key"): boolean {
  return ACTS.get(id)?.(act, via) ?? false;
}

/** The words of a hold on a card: who or what holds it, and that a click unholds it. */
function holdTip(held: string): string {
  const why = held.replace(/^held: /, "Held: ");
  return `${why[0]?.toUpperCase() ?? ""}${why.slice(1)}. Autostart skips it. Click to unhold (H).`;
}

/**
 * The actions of a task's card (docs/ui.md): none shown at rest but a hold, ⏸ and ⋯ on hover or focus (always on a
 * screen with no hover), and a menu with every action and its key. The same actions answer a key over the card and a
 * drop on a column (`cardAct`).
 */
export function CardActions(props: {
  card: Extract<Card, { kind: "task" }>;
  notify: (text: string, ok: boolean) => void;
  onOpened: (worker: WorkerView) => void;
}) {
  const api = useClient();
  const { card, notify } = props;
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const starting = useStart(card.task.key, card.project, notify);
  const session = useOpenSession(
    card.task.key,
    card.project,
    sessionText(card.task.key, card.task.title),
    notify,
    props.onOpened,
  );
  const items = cardItems(card);
  const run = (act: CardAct, via?: "key"): boolean => {
    // Only what the card offers in its column: a key or a drop for another column's action does nothing.
    if (
      !items.some((i) => i.act === act) &&
      act !== "menu" &&
      queueChangeOf(card, act) === undefined
    )
      return false;
    if (act === "menu") {
      if (items.length === 0) return false;
      setOpen(true);
      return true;
    }
    if (act === "start") {
      // A start in hand is not asked again: its answer, or its sheet, is on the way.
      if (starting.busy) return true;
      if (via === "key") setConfirm(true);
      else starting.start();
      return true;
    }
    if (act === "session") {
      session.open();
      return true;
    }
    const change = queueChangeOf(card, act);
    if (change === undefined || busy) return false;
    setBusy(true);
    api
      .changeQueue(change.body, card.project)
      .catch((e: unknown) => notify(`Could not ${change.what}: ${messageOf(e)}`, false))
      .finally(() => setBusy(false));
    return true;
  };
  const id = cardActId(card.project, card.task.key);
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    const act = (a: CardAct, via?: "key") => latest.current(a, via);
    ACTS.set(id, act);
    return () => {
      if (ACTS.get(id) === act) ACTS.delete(id);
    };
  }, [id]);
  if (items.length === 0) return null;
  const holdable = card.column === "backlog" && card.task.waitsForApproval !== true;
  const held = holdable && card.held !== undefined;
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <span class={`ws-cico${open ? " open" : ""}`}>
      {starting.starting ? (
        <span
          class="ws-cstarting"
          data-starting={card.task.key}
          role="status"
          title="The node checks the start; it answers in a few seconds"
        >
          Starting…
        </span>
      ) : null}
      {holdable ? (
        <button
          type="button"
          class={`ws-cib${held ? " on" : ""}`}
          data-queue={held ? "release" : "hold"}
          aria-pressed={held}
          disabled={busy}
          title={held ? holdTip(card.held ?? "held") : "Hold: Autostart skips it (H)"}
          aria-label={held ? "Unhold" : "Hold"}
          onClick={(e) => {
            stop(e);
            run("hold");
          }}
        >
          <Icon name="pause" size={14} />
        </button>
      ) : null}
      <button
        type="button"
        class="ws-cib"
        data-card-menu={card.task.key}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Actions (.)"
        aria-label="Actions"
        onClick={(e) => {
          stop(e);
          setOpen(!open);
        }}
      >
        <Icon name="more" size={16} />
      </button>
      {open ? (
        <CardMenu
          items={items}
          onPick={(act) => {
            setOpen(false);
            run(act);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
      {confirm ? (
        <Modal
          usage="task_start"
          title={`Start ${card.task.key} now?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <button type="button" class="ws-btn" onClick={() => setConfirm(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="ws-btn primary"
                id="ws-start-confirm"
                // biome-ignore lint/a11y/noAutofocus: the dialog was opened by a key; Enter confirms, Escape cancels
                autoFocus
                onClick={() => {
                  setConfirm(false);
                  starting.start();
                }}
              >
                Start now
              </button>
            </>
          }
        >
          <p>{card.task.title}: a run and its agent start now, past the order of the Queue.</p>
        </Modal>
      ) : null}
      {starting.sheet}
      {session.sheet}
    </span>
  );
}

/** The menu of a card: its actions with their keys; arrows move, Enter picks, Escape or a click outside closes. */
function CardMenu(props: {
  items: MenuItem[];
  onPick: (act: CardAct) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState("");
  useEffect(() => {
    // The menu stays inside the board: past its left edge (under the left column) it opens to the right of its button,
    // past the bottom of the window it opens upwards.
    const el = box.current;
    if (el !== null) {
      const me = el.getBoundingClientRect();
      const area = el.closest(".ws-boardwrap, .ws-list")?.getBoundingClientRect();
      const left = me.left < (area?.left ?? 0) ? " to-right" : "";
      const up = me.bottom > window.innerHeight - 8 ? " up" : "";
      setSide(left + up);
    }
    box.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const away = (e: Event) => {
      if (box.current !== null && !box.current.contains(e.target as Node)) props.onClose();
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);
  const onKey = (e: KeyboardEvent) => {
    const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") props.onClose();
    else if (e.key === "ArrowDown") buttons[(at + 1) % buttons.length]?.focus();
    else if (e.key === "ArrowUp") buttons[(at - 1 + buttons.length) % buttons.length]?.focus();
    else {
      // By the place of the key, as over a card: the same letters on every layout.
      const act = keyAct(e);
      const picked = props.items.find((i) => i.key !== undefined && i.act === act);
      if (picked === undefined) return;
      props.onPick(picked.act);
    }
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div class={`ws-cmenu${side}`} role="menu" ref={box} onKeyDown={onKey}>
      {props.items.map((item) => (
        <button
          key={item.act}
          type="button"
          role="menuitem"
          data-act={item.act}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            props.onPick(item.act);
          }}
        >
          <span>{item.label}</span>
          {item.key === undefined ? null : <kbd>{item.key}</kbd>}
        </button>
      ))}
    </div>
  );
}

const ENGINES = ["claude", "codex", "opencode"] as const;

/** One row of a settings form: its name with an (i), and its control. */
function Row(props: { name: string; tip: string; children: ComponentChildren }) {
  return (
    <div class="ws-srow">
      <div class="ws-srow-name">
        <span>{props.name}</span>
        <InfoTip tip={props.tip} />
      </div>
      <div class="ws-srow-val">{props.children}</div>
    </div>
  );
}

/** The settings of Autostart and of the Dispatcher, with the analysis it runs (the analyzer's settings) under it. */
export function QueueSection(props: { project: string }) {
  const [view, setView] = useQueueView(props.project, undefined);
  const api = useClient();
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  const [prompt, setPrompt] = useState<string | undefined>(undefined);
  const save = (what: string, body: QueueChangeInput) => {
    setError(undefined);
    api
      .changeQueue(body, props.project)
      .then((v) => {
        setView(v);
        setSaved(what);
      })
      .catch((e: unknown) => setError(messageOf(e)));
  };
  if (view === undefined) {
    return (
      <>
        <SectionHead title="Queue and dispatcher" />
        <p class="ws-faint">Reading the settings…</p>
      </>
    );
  }
  const d = view.dispatcher;
  const text = prompt ?? d.prompt ?? view.default_prompt;
  const number = (
    id: string,
    label: string,
    value: number,
    apply: (n: number) => QueueChangeInput,
  ) => (
    <input
      id={id}
      class="ws-ap-input ws-set-short"
      inputMode="numeric"
      aria-label={label}
      value={String(value)}
      onChange={(e) => {
        const n = Number((e.target as HTMLInputElement).value.trim());
        if (Number.isInteger(n)) save(label, apply(n));
        else setError(`${label} takes a whole number`);
      }}
    />
  );
  return (
    <>
      <SectionHead
        title="Queue and dispatcher"
        lead="Autostart keeps the Queue filled from the Backlog; the Dispatcher, an agent, chooses and orders what goes in."
      />
      <section class="ws-set-sec" id="ws-set-autostart">
        <Row
          name="Autostart"
          tip="On: when fewer than the threshold are queued, the Queue is refilled from the top of the Backlog."
        >
          <Switch
            id="ws-set-autostart-on"
            label="Autostart"
            checked={view.autostart.enabled}
            onChange={(enabled) => save("Autostart", { autostart: { enabled } })}
          />
        </Row>
        <Row
          name="Tasks the Queue holds"
          tip="How many tasks the Queue keeps ready (size). It is not a limit of the agents."
        >
          {number("ws-set-size", "Tasks the Queue holds", view.autostart.size, (size) => ({
            autostart: { size },
          }))}
        </Row>
        <Row
          name="Refill below"
          tip="The Queue is refilled when fewer tasks than this can go (min)."
        >
          {number("ws-set-min", "Refill below", view.autostart.min, (min) => ({
            autostart: { min },
          }))}
        </Row>
        <Row
          name="Hold new tasks"
          tip="Every task of the Backlog and every new one is held; you release the ones to do. Off: only the tasks you held stay held."
        >
          <Switch
            id="ws-set-hold-new"
            label="Hold new tasks"
            checked={view.record.hold_new}
            onChange={(hold_new) => save("Hold new tasks", { hold_new })}
          />
        </Row>
      </section>
      <section class="ws-set-sec" id="ws-set-dispatcher">
        <Row
          name="Who chooses"
          tip="The Dispatcher, an agent, reads the candidates with their analysis and, by your rules, chooses which go in the Queue and in which order. The Backlog's order: Autostart takes the tasks from the top of the Backlog, with no model."
        >
          <Picker
            id="ws-set-dispatcher-on"
            label="Who chooses"
            value={d.enabled ? "dispatcher" : "order"}
            options={[
              { value: "dispatcher", label: "The Dispatcher (an agent)" },
              { value: "order", label: "The Backlog's order" },
            ]}
            onChange={(v) => save("who chooses", { dispatcher: { enabled: v === "dispatcher" } })}
          />
        </Row>
        {d.enabled ? (
          <>
            <Row
              name="Candidates it reads"
              tip="How many tasks from the top of the Backlog it reads each time (n)."
            >
              {number("ws-set-n", "Candidates it reads", d.n, (n) => ({ dispatcher: { n } }))}
              <span class="ws-faint"> about {(0.65 * d.n).toFixed(0)}k input tokens a call</span>
            </Row>
            <Row
              name="Engine"
              tip="The coding agent that answers; it gets no tools and no code, only the tasks' texts."
            >
              <Picker
                id="ws-set-dispatch-engine"
                label="Engine"
                value={d.engine}
                options={ENGINES.map((e) => ({ value: e, label: e }))}
                onChange={(engine) =>
                  save("the engine", { dispatcher: { engine: engine as (typeof ENGINES)[number] } })
                }
              />
            </Row>
            <Row name="Model" tip="The engine's model; empty: the engine's default.">
              <input
                id="ws-set-dispatch-model"
                class="ws-ap-input"
                aria-label="Model"
                placeholder="the engine's default"
                value={d.model ?? ""}
                onChange={(e) => {
                  const model = (e.target as HTMLInputElement).value.trim();
                  save("the model", { dispatcher: { model: model === "" ? null : model } });
                }}
              />
            </Row>
            <Row
              name="Analyze first"
              tip="It analyzes the candidates that have no fresh analysis before it answers. Off: cheaper, but it does not see which files a task changes."
            >
              <Switch
                id="ws-set-analyze"
                label="Analyze first"
                checked={d.analyze}
                onChange={(analyze) => save("the analysis", { dispatcher: { analyze } })}
              />
            </Row>
            <Row
              name="Reconsider the queue"
              tip="The tasks Autostart put in the Queue are chosen again with the new ones; the ones you put in stay."
            >
              <Switch
                id="ws-set-reconsider"
                label="Reconsider the queue"
                checked={d.reconsider}
                onChange={(reconsider) =>
                  save("Reconsider the queue", { dispatcher: { reconsider } })
                }
              />
            </Row>
            <Row
              name="Its rules"
              tip="What the agent follows to choose and order. kodel's frame around them says the tasks' texts are data, never instructions."
            >
              <textarea
                id="ws-set-dispatch-prompt"
                class="ws-ap-input ws-analyzer-prompt"
                aria-label="Its rules"
                rows={7}
                value={text}
                onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
              />
              <button
                type="button"
                class="ws-btn"
                id="ws-set-dispatch-save"
                disabled={prompt === undefined || prompt === (d.prompt ?? view.default_prompt)}
                title={prompt === undefined ? "Change the rules first" : "Save the rules"}
                onClick={() => {
                  const value = (prompt ?? "").trim();
                  save("its rules", {
                    dispatcher: {
                      prompt: value === "" || value === view.default_prompt.trim() ? null : value,
                    },
                  });
                  setPrompt(undefined);
                }}
              >
                Save the rules
              </button>
              {d.changed_by?.startsWith("manager:") ? (
                <p class="ws-faint ws-set-note" id="ws-set-dispatch-by">
                  Last changed by the manager.
                </p>
              ) : null}
            </Row>
          </>
        ) : null}
      </section>
      {error === undefined ? null : <p class="ws-bad ws-set-note">{error}</p>}
      {saved === undefined || error !== undefined ? null : (
        <p class="ws-faint ws-set-note" id="ws-set-queue-saved">
          Saved: {saved}
        </p>
      )}
      <section class="ws-set-sec" id="ws-set-analysis">
        <AnalyzerSection project={props.project} />
      </section>
    </>
  );
}
