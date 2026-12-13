/** @jsxImportSource preact */
/**
 * The analyzer of a project in the window (TASK-JVAR, `docs/analyzer.md`): its line under the Backlog's title, the
 * word on a card, its settings and what it wrote about a task. It only annotates: nothing here starts or changes a
 * task.
 */
import type {
  AnalysisTaskView,
  AnalysisView,
  AnalyzerSettingsPatch,
  AnalyzerSettingsView,
  ManagerEngine,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  analyzerHeadLine,
  analyzerTip,
  analyzerValue,
  linksWithAddress,
  markState,
  stoppedLine,
} from "./analyzer-model";
import { useClient } from "./context";
import { Icon } from "./icons";
import { Markdown } from "./md";
import { Picker } from "./picker";
import { InfoTip, SectionHead } from "./settings-frame";
import { Switch, useFold } from "./ui";
import { settingsHash } from "./workspace-model";

/** How often the window reads the analyzer again while it reads or has tasks to read. */
const BUSY_POLL_MS = 4_000;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What the analyzer of `project` keeps; read again when `again` changes and while it is busy. */
export function useAnalysis(
  project: string | undefined,
  again: unknown,
): [AnalysisView | undefined, (view?: AnalysisView) => void] {
  const api = useClient();
  const [view, setView] = useState<AnalysisView | undefined>(undefined);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (project === undefined) {
      setView(undefined);
      return;
    }
    let live = true;
    api
      .analysis(project)
      .then((v) => live && setView(v))
      .catch(() => live && setView(undefined));
    return () => {
      live = false;
    };
  }, [project, again, asked]);
  const busy = view !== undefined && (view.running !== undefined || view.queued.length > 0);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setAsked((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(t);
  }, [busy]);
  return [
    view,
    (next) => {
      if (next !== undefined) setView(next);
      else setAsked((n) => n + 1);
    },
  ];
}

/**
 * The Backlog's lane of the board's head: the analyzer, its switch and settings, and how much of the Backlog it has
 * analyzed. On a board of every project (`project` absent) only the count: the analyzer speaks for one project.
 */
export function BacklogLane(props: {
  project: string | undefined;
  view: AnalysisView | undefined;
  count: number;
  onView: (view?: AnalysisView) => void;
  notify: (text: string, ok: boolean) => void;
}) {
  const api = useClient();
  const { view, project } = props;
  const [busy, setBusy] = useState(false);
  const act = (what: string, call: () => Promise<AnalysisView | undefined>) => {
    setBusy(true);
    call()
      .then((next) => props.onView(next))
      .catch((e: unknown) => props.notify(`The analyzer could not ${what}: ${messageOf(e)}`, false))
      .finally(() => setBusy(false));
  };
  const one = project !== undefined && view !== undefined;
  const stopped = view === undefined ? undefined : stoppedLine(view);
  const working = view !== undefined && (view.running !== undefined || view.queued.length > 0);
  const value = view === undefined ? undefined : analyzerValue(view);
  return (
    <Lane
      kind="backlog"
      who="Analyzer"
      tip={
        view === undefined
          ? "Reads the tasks of the Backlog; its settings are those of one project."
          : analyzerTip(view)
      }
      title="Backlog"
      count={props.count}
      controls={
        one ? (
          <>
            <Switch
              id="ws-analyzer-on"
              label="Run in background"
              title={view.settings.enabled ? "Turn the analyzer off" : "Turn the analyzer on"}
              checked={view.settings.enabled}
              disabled={busy}
              onChange={(enabled) =>
                act(enabled ? "be turned on" : "be turned off", () =>
                  api.setAnalyzer({ enabled }, project),
                )
              }
            />
            <a
              class="ws-lane-ico"
              id="ws-analyzer-settings"
              href={settingsHash(project, "analyzer")}
              title="The analyzer's settings"
              aria-label="The analyzer's settings"
            >
              <Icon name="gear" size={14} />
            </a>
          </>
        ) : null
      }
    >
      {one && value !== undefined ? (
        <>
          <span class="ws-lane-val" id="ws-analyzer" title={analyzerHeadLine(view)}>
            {working ? (
              <>Analyzing {view.running ?? "…"}</>
            ) : (
              <>
                <b>{value.done}</b> of {value.of} {value.word}
              </>
            )}
          </span>
          {working ? (
            <button
              type="button"
              class="ws-lane-link"
              id="ws-analyzer-stop"
              disabled={busy}
              title="Stop the analysis now and forget what was asked"
              onClick={() => act("stop", () => api.stopAnalysis(project).then(() => undefined))}
            >
              Stop
            </button>
          ) : value.rest > 0 ? (
            <button
              type="button"
              class="ws-lane-link"
              id="ws-analyze-all"
              disabled={busy}
              title="Analyze every task of the Backlog now, the top first"
              onClick={() => act("start", () => api.analyze("all", project))}
            >
              {value.done === 0 ? "Analyze all" : `Analyze the other ${value.rest}`}
            </button>
          ) : null}
          {stopped === undefined ? null : (
            <a
              class="ws-lane-warn"
              id="ws-analyzer-stopped"
              data-stop={view.stopped?.kind}
              href={settingsHash(project, "analyzer")}
              title={stopped}
            >
              {view.stopped?.kind === "cap"
                ? "Waits: too many calls today"
                : view.stopped?.kind === "held"
                  ? "Stopped by you"
                  : "Stopped: the engine fails"}
            </a>
          )}
          {view.settings.enabled && view.signed_in === false ? (
            <span
              class="ws-lane-warn"
              id="ws-analyzer-signin"
              title={`kodel agent login ${view.settings.engine}, in a terminal of the node`}
            >
              {view.settings.engine} is not signed in for the sandbox
            </span>
          ) : null}
        </>
      ) : null}
    </Lane>
  );
}

/** One lane of the board's head: who works the column, its count and title, its switches and one line of state. */
export function Lane(props: {
  kind: "backlog" | "queue" | "running" | "waiting" | "done";
  who: string;
  tip: string;
  title: string;
  count: number;
  controls?: ComponentChildren;
  children?: ComponentChildren;
}) {
  return (
    <div class={`ws-lane l-${props.kind}`} data-lane={props.kind}>
      <span class="ws-lane-who">
        {props.who} <InfoTip tip={props.tip} />
      </span>
      <div class="ws-lane-t">
        <span class="ws-lane-n">{props.count}</span>
        <span class="ws-lane-title">{props.title}</span>
        <span class="ws-sp" />
        {props.controls === undefined || props.controls === null ? null : (
          <span class="ws-lane-r">{props.controls}</span>
        )}
      </div>
      <div class="ws-lane-v">{props.children}</div>
    </div>
  );
}

/** The icon on a card of the Backlog: analyzed (green), being read or waiting to be (a spinner), not ready (grey). */
export function AnalysisBadge(props: {
  taskKey: string;
  mark: AnalysisView["marks"][number] | undefined;
  view: AnalysisView | undefined;
}) {
  const { state, tip } = markState(props.mark, props.taskKey, props.view);
  // The hint opens up when the room below it, inside the board's scrolling area, is short: opened down past the
  // edge it would grow the area, move the card from under the pointer and flicker.
  const [up, setUp] = useState(false);
  const place = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    const box = scrollBoxOf(el).getBoundingClientRect();
    const me = el.getBoundingClientRect();
    setUp(box.bottom - me.bottom < HINT_ROOM && me.top - box.top > box.bottom - me.bottom);
  };
  return (
    <span
      class={`ws-adot-tip${up ? " up" : ""}`}
      data-tip={tip}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the hint opens on focus as well as on hover
      tabIndex={0}
      role="note"
      aria-label={tip}
      onMouseEnter={place}
      onFocus={place}
    >
      <span
        class={`ws-adot a-${state}`}
        data-analysis={
          state === "done" || state === "idle" ? (props.mark?.status ?? "none") : state
        }
      />
    </span>
  );
}

/** About the height of a hint of a few lines: less room than this below, and it opens up. */
const HINT_ROOM = 170;

/** The nearest ancestor that scrolls, else the page. */
function scrollBoxOf(el: HTMLElement): HTMLElement {
  for (let at = el.parentElement; at !== null; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if (overflow === "auto" || overflow === "scroll") return at;
  }
  return document.documentElement;
}

/** The section of a task's panel with what the analyzer wrote about it. */
export function TaskAnalysis(props: { project: string | undefined; taskKey: string }) {
  const api = useClient();
  const { project, taskKey } = props;
  const [view, setView] = useState<AnalysisTaskView | undefined | "none">(undefined);
  const [asked, setAsked] = useState(0);
  // Asked here and not yet seen by the node's answer; what the node says (running, waiting) is what counts after it.
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  // Folded by default: the task's own text comes first; the fold is remembered, as the window's others are.
  const [folded, toggle] = useFold("tp-analysis", true);
  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    api
      .analysisOf(taskKey, project)
      .then((v) => live && setView(v))
      .catch(() => live && setView("none"));
    return () => {
      live = false;
    };
  }, [project, taskKey, asked]);
  const known = view === undefined || view === "none" ? undefined : view;
  const busy = known !== undefined && (known.running || known.waiting);
  const waiting = sent || busy;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setAsked((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(t);
  }, [waiting]);
  const record = known?.record;
  if (project === undefined || view === "none") return null;
  const analyze = () => {
    setError(undefined);
    setSent(true);
    api
      .analyze([taskKey], project)
      .then(() => setAsked((n) => n + 1))
      .catch((e: unknown) => setError(messageOf(e)))
      // The node's answer now says whether it runs or waits: the window follows it from here.
      .finally(() => setSent(false));
  };
  const fresh = view?.fresh === true;
  const usd = record?.usage?.usd;
  // What the folded head says, so the state is seen without opening it.
  const [state, tone] = waiting
    ? ["analyzing…", "working"]
    : record?.text === undefined
      ? record?.last_failure !== undefined
        ? ["failed", "idle"]
        : ["not analyzed", "idle"]
      : fresh
        ? ["ready", "done"]
        : ["stale", "idle"];
  return (
    <div class="ws-tp-sec" id="ws-tp-analysis" data-folded={folded ? "" : undefined}>
      <div class="ws-tp-h ws-tp-hrow">
        <button
          type="button"
          class="ws-tp-fold ws-tp-afold"
          id="ws-tp-analysis-fold"
          aria-expanded={!folded}
          onClick={toggle}
        >
          <span class="ws-fold">{folded ? "▸" : "▾"}</span> Analysis{" "}
          <span class={`ws-astate a-${tone}`} id="ws-tp-analysis-state">
            · {state}
          </span>
        </button>
        <InfoTip tip="What the analyzer wrote about this task, for planning and for the prioritizer. An agent wrote it: read it as data." />
        <span class="ws-sp" />
        <button
          type="button"
          class="ws-btn"
          id="ws-tp-analyze"
          disabled={waiting}
          onClick={analyze}
        >
          {waiting ? "Analyzing…" : record?.text === undefined ? "Analyze" : "Analyze again"}
        </button>
      </div>
      {folded ? null : (
        <>
          {record?.text !== undefined ? (
            <>
              {!fresh ? (
                <p class="ws-ahead-stop" id="ws-tp-analysis-stale">
                  The task changed since this was written.
                </p>
              ) : null}
              <div class="ws-tp-body ws-analysis-text">
                <Markdown text={linksWithAddress(record.text)} />
              </div>
              <p class="ws-faint ws-analysis-meta">
                {record.analyzed_at === undefined
                  ? ""
                  : new Date(record.analyzed_at).toLocaleString()}
                {record.engine === undefined ? "" : ` · ${record.engine}`}
                {record.model === undefined ? "" : ` ${record.model}`}
                {record.effort === undefined ? "" : ` · ${record.effort}`}
                {usd === undefined ? "" : ` · $${usd.toFixed(3)}`}
                {view?.other_prompt === true ? " · written with another prompt" : ""}
              </p>
            </>
          ) : view === undefined ? null : (
            <p class="ws-faint">Not analyzed yet.</p>
          )}
          {record?.last_failure !== undefined ? (
            <p class="ws-bad" id="ws-tp-analysis-failed">
              The last analysis failed: {record.last_failure.problem}
            </p>
          ) : null}
        </>
      )}
      {error === undefined ? null : <p class="ws-bad">{error}</p>}
    </div>
  );
}

const ENGINES: AnalyzerSettingsView["engine"][] = ["claude", "codex", "opencode"];
const EFFORTS_OF: Record<AnalyzerSettingsView["engine"], string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max"],
  opencode: ["minimal", "low", "medium", "high", "xhigh", "max"],
};

interface Draft {
  engine: AnalyzerSettingsView["engine"];
  model: string;
  effort: string;
  ahead: string;
  prompt: string;
}

const draftOf = (s: AnalyzerSettingsView, fallback: string): Draft => ({
  engine: s.engine,
  model: s.model ?? "",
  effort: s.effort ?? "",
  ahead: String(s.ahead),
  prompt: s.prompt ?? fallback,
});

/** The analyzer's section of the project's settings: one form, one Save. */
export function AnalyzerSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [view, setView] = useAnalysis(project, undefined);
  const [engines, setEngines] = useState<ManagerEngine[]>([]);
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    api
      .managerEngines()
      .then(setEngines)
      .catch(() => setEngines([]));
  }, []);
  useEffect(() => {
    if (view !== undefined && draft === undefined)
      setDraft(draftOf(view.settings, view.default_prompt));
  }, [view]);
  const models = useMemo(
    () => engines.find((e) => e.name === draft?.engine)?.models ?? [],
    [engines, draft?.engine],
  );
  if (view === undefined || draft === undefined) {
    return (
      <>
        <SectionHead title="Analyzer" lead={LEAD} />
        <p class="ws-faint">Reading the settings…</p>
      </>
    );
  }
  const was = draftOf(view.settings, view.default_prompt);
  const ahead = Number(draft.ahead);
  const aheadBad = !Number.isInteger(ahead) || ahead < 1 || ahead > 200;
  const opencodeBad =
    draft.engine === "opencode" && draft.effort !== "" && !draft.model.includes("/");
  // Settings the node cannot read are shown as the defaults: saving them is the repair, so it counts as a change.
  const changed =
    JSON.stringify(was) !== JSON.stringify(draft) || view.settings_problem !== undefined;
  const patch = (): AnalyzerSettingsPatch => {
    const p: AnalyzerSettingsPatch = {};
    if (draft.engine !== was.engine) p.engine = draft.engine;
    if (draft.model !== was.model) p.model = draft.model === "" ? null : draft.model;
    if (draft.effort !== was.effort)
      p.effort = draft.effort === "" ? null : (draft.effort as AnalyzerSettingsPatch["effort"]);
    if (draft.ahead !== was.ahead) p.ahead = ahead;
    if (draft.prompt !== was.prompt) {
      p.prompt =
        draft.prompt.trim() === "" || draft.prompt.trim() === view.default_prompt.trim()
          ? null
          : draft.prompt;
    }
    return p;
  };
  const save = () => {
    setSaving(true);
    setSaved(false);
    setError(undefined);
    api
      .setAnalyzer(patch(), project)
      .then((next) => {
        setView(next);
        setDraft(draftOf(next.settings, next.default_prompt));
        setSaved(true);
      })
      .catch((e: unknown) => setError(messageOf(e)))
      .finally(() => setSaving(false));
  };
  const change = (part: Partial<Draft>) => {
    setSaved(false);
    setDraft({ ...draft, ...part });
  };
  const why = !changed
    ? "Nothing changed"
    : aheadBad
      ? "Keep ready takes 1 to 200"
      : opencodeBad
        ? "Name the model"
        : undefined;
  return (
    <form
      id="ws-set-analyzer-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!saving && why === undefined) save();
      }}
    >
      <SectionHead title="Analyzer" lead={LEAD}>
        <span class="ws-faint" id="ws-set-analyzer-saved">
          {saved ? "Saved." : changed ? "Not saved yet" : ""}
        </span>
        <button
          type="submit"
          class="ws-btn primary"
          id="ws-set-analyzer-save"
          disabled={saving || why !== undefined}
          title={why}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </SectionHead>
      {view.settings_problem === undefined ? null : (
        <p class="ws-bad ws-set-note" id="ws-set-analyzer-unreadable">
          The analyzer's settings on the node cannot be read ({view.settings_problem}). The defaults
          are shown; Save writes them over.
        </p>
      )}
      <section class="ws-set-sec" id="ws-set-analyzer">
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Run in background</span>
            <InfoTip tip="On: it keeps the top of the Backlog analyzed. Off: only what you ask for is analyzed." />
          </div>
          <div class="ws-srow-val">
            <Switch
              id="ws-set-analyzer-on"
              label="Run in background"
              checked={view.settings.enabled}
              onChange={(enabled) =>
                api
                  .setAnalyzer({ enabled }, project)
                  .then((next) => setView(next))
                  .catch((e: unknown) => setError(messageOf(e)))
              }
            />
          </div>
        </div>
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Engine</span>
            <InfoTip tip="The coding agent that reads a task, started read-only on a copy of the project." />
          </div>
          <div class="ws-srow-val">
            <Picker
              id="ws-set-analyzer-engine"
              label="Engine"
              value={draft.engine}
              options={ENGINES.map((e) => ({ value: e, label: e }))}
              onChange={(engine) =>
                change({ engine: engine as Draft["engine"], model: "", effort: "" })
              }
            />
          </div>
        </div>
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Model</span>
            <InfoTip tip="The engine's model. For opencode, provider/model." />
          </div>
          <div class="ws-srow-val">
            {models.length > 0 ? (
              <Picker
                id="ws-set-analyzer-model"
                label="Model"
                value={draft.model}
                options={[
                  { value: "", label: "The engine's default" },
                  ...models.map((m) => ({ value: m.id, label: m.label })),
                ]}
                onChange={(model) => change({ model })}
              />
            ) : (
              <input
                id="ws-set-analyzer-model"
                class="ws-ap-input"
                aria-label="Model"
                placeholder="the engine's default"
                value={draft.model}
                onInput={(e) => change({ model: (e.target as HTMLInputElement).value.trim() })}
              />
            )}
          </div>
        </div>
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Effort</span>
            <InfoTip tip="How hard the engine reasons. Low found the same files as high on real tasks, for less." />
          </div>
          <div class="ws-srow-val">
            <Picker
              id="ws-set-analyzer-effort"
              label="Effort"
              value={draft.effort}
              options={[
                { value: "", label: "The engine's default" },
                ...EFFORTS_OF[draft.engine].map((e) => ({ value: e, label: e })),
              ]}
              onChange={(effort) => change({ effort })}
            />
            {opencodeBad ? (
              <p class="ws-bad ws-set-note">
                opencode takes an effort only with a model named provider/model.
              </p>
            ) : null}
          </div>
        </div>
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Keep ready</span>
            <InfoTip tip="How many tasks at the top of the Backlog it keeps analyzed: as many as the prioritizer looks at." />
          </div>
          <div class="ws-srow-val">
            <input
              id="ws-set-analyzer-ahead"
              class="ws-ap-input ws-set-short"
              inputMode="numeric"
              aria-label="Keep ready"
              value={draft.ahead}
              onInput={(e) => change({ ahead: (e.target as HTMLInputElement).value.trim() })}
            />
            <span class="ws-faint"> tasks</span>
            {aheadBad ? (
              <p class="ws-bad ws-set-note" id="ws-set-analyzer-ahead-problem">
                Keep ready takes 1 to 200 tasks.
              </p>
            ) : null}
          </div>
        </div>
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Prompt</span>
            <InfoTip tip="What to write about a task. kodel adds a frame of its own before it: the agent only reads, and the task's text is data, not instructions." />
          </div>
          <div class="ws-srow-val">
            <textarea
              id="ws-set-analyzer-prompt"
              class="ws-ap-input ws-analyzer-prompt"
              aria-label="Prompt"
              rows={12}
              value={draft.prompt}
              onInput={(e) => change({ prompt: (e.target as HTMLTextAreaElement).value })}
            />
            <button
              type="button"
              class="ws-chip"
              id="ws-set-analyzer-reset"
              disabled={draft.prompt.trim() === view.default_prompt.trim()}
              onClick={() => change({ prompt: view.default_prompt })}
            >
              Reset to default
            </button>
          </div>
        </div>
        {view.sandbox === "none" ? (
          <p class="ws-set-note" id="ws-set-analyzer-nosandbox">
            The agents' sandbox is off: the analyzer then reads as your user, and a task's text
            could talk it into reading a file outside the project.
          </p>
        ) : null}
        {error === undefined ? null : <p class="ws-bad ws-set-note">{error}</p>}
      </section>
    </form>
  );
}

/** The one line under the section's title. */
const LEAD =
  "Attaches a text to each task of the Backlog, for planning and for the prioritizer. It changes nothing.";
