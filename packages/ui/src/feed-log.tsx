/** @jsxImportSource preact */
/**
 * The log of a step in the run feed (TASK-PSJR): the person's and the agent's words where they were said, the calls
 * of tools folded into series that open to each call's request and response, and a subagent as a card of its own with
 * its whole log. The model is `feed-log-model.ts`.
 */
import type { FeedEntry, FeedEntryBody, SubagentView } from "@kodel-ai/run-feed";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { callText, type LogGroup, logGroups, seriesText } from "./feed-log-model";
import { Markdown } from "./md";
import {
  refusalCode,
  spanText,
  toolLabel,
  toolSummary,
  withoutDecisionHints,
} from "./task-feed-model";

/** What a log reads besides its lines: the bodies of its calls and its subagents. */
export interface LogSource {
  bodies: Record<string, FeedEntryBody>;
  subagents: Record<string, SubagentView>;
}

/** Reads the whole body of a call kept beside its session, for "Show all". */
export type LoadBody = (
  ref: string,
) => Promise<{ input: string; output: string; truncated?: boolean }>;

function Typing() {
  return (
    <span class="tf-typing" role="img" aria-label="working">
      <i />
      <i />
      <i />
    </span>
  );
}

const lastLine = (text: string | undefined) =>
  (text ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.trim() !== "")
    .at(-1)
    ?.replace(/^#\s*/, "")
    .slice(0, 80) ?? "";

/** A call of kodel's own tools: its answer is JSON for the agent, read by opening the call, not on its row. */
const KODEL_CALL = /^(?:mcp__kodel[a-z0-9-]*__|kodel[._])/;

/** One call of a tool: a row that opens to what was asked and what came back. */
export function ToolCall(props: {
  entry: FeedEntry;
  body: FeedEntryBody | undefined;
  tech: boolean;
  loadBody?: LoadBody | undefined;
}) {
  const { entry: e, body } = props;
  const [open, setOpen] = useState(false);
  const [whole, setWhole] = useState<{ input: string; output: string } | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const denied = e.permission?.status === "denied";
  const out = body?.output ?? "";
  const lines =
    e.lines_added !== undefined || e.lines_removed !== undefined
      ? `+${e.lines_added ?? 0}${e.lines_removed ? ` −${e.lines_removed}` : ""}`
      : "";
  const said = e.file_path ? { text: e.file_path } : toolSummary(e.tool_name, e.preview ?? "");
  const refused = refusalCode(out);
  const state = e.pending ? "live" : denied || e.status === "error" ? "bad" : "ok";
  const input = whole?.input ?? body?.input ?? said.raw ?? "";
  const output = whole?.output ?? out;
  const readAll = async () => {
    const ref = body?.ref;
    if (!ref || !props.loadBody) return;
    setLoading(true);
    setError(undefined);
    try {
      const got = await props.loadBody(ref);
      setWhole({ input: got.input, output: got.output });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div class={`tf-call${open ? " open" : ""}`} data-entry={e.id}>
      <button
        type="button"
        class={`tf-tool tf-callh${state === "bad" ? " bad" : ""}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span class="tf-fold" aria-hidden="true" />
        <span class={`tf-mark ${state}${denied ? " ref" : ""}`} aria-hidden="true" />
        <span class="t" title={e.tool_name}>
          {toolLabel(e.tool_name)}
        </span>
        {props.tech && e.tool_name.toLowerCase() !== toolLabel(e.tool_name).toLowerCase() ? (
          <span class="tf-tech">{e.tool_name}</span>
        ) : null}
        <span class="o">{said.text}</span>
        {e.pending ? (
          <Typing />
        ) : denied ? (
          <span class="x">refused by the {e.permission?.policy ?? "engine"}</span>
        ) : e.status === "error" ? (
          <span class="x">failed</span>
        ) : lines ? (
          <span class="x">{lines}</span>
        ) : refused ? (
          <span class="x">refused: {refused}</span>
        ) : out && !e.file_path && !KODEL_CALL.test(e.tool_name) ? (
          <span class="x" title={lastLine(out)}>
            {lastLine(out)}
          </span>
        ) : null}
        {e.duration_ms ? <span class="tf-dur">{spanText(e.duration_ms)}</span> : null}
      </button>
      {open ? (
        <div class="tf-callb">
          <div class="tf-calll">Request</div>
          <pre>{input ? callText(input) : "—"}</pre>
          <div class="tf-calll">
            Response
            {body?.ref && props.loadBody && whole === undefined ? (
              <button
                type="button"
                class="tf-more"
                disabled={loading}
                onClick={() => void readAll()}
              >
                {loading ? "Loading…" : "Show all"}
              </button>
            ) : null}
          </div>
          <pre class={state === "bad" ? "bad" : undefined}>
            {e.pending
              ? "Running…"
              : denied
                ? `Refused by the ${e.permission?.policy ?? "engine"}${body?.output ? `: ${body.output}` : ""}`
                : output
                  ? callText(output)
                  : "—"}
          </pre>
          {error ? <div class="tf-bad tf-small">{error}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** A run of calls folded into one row: how many and which; open, each call is a row of its own. */
function CallSeries(props: {
  group: Extract<LogGroup, { kind: "calls" }>;
  source: LogSource;
  tech: boolean;
  live: boolean;
  loadBody?: LoadBody | undefined;
}) {
  const [toggled, setToggled] = useState<boolean | undefined>();
  const open = toggled ?? props.live;
  const pending = props.group.entries.some((e) => e.pending);
  return (
    <div class={`tf-series${open ? " open" : ""}`}>
      <button
        type="button"
        class="tf-tool tf-seriesh"
        aria-expanded={open}
        onClick={() => setToggled(!open)}
      >
        <span class="tf-fold" aria-hidden="true" />
        <span class="o">{seriesText(props.group.entries, toolLabel)}</span>
        {pending ? <Typing /> : null}
      </button>
      {open ? (
        <div class="tf-seriesb">
          {props.group.entries.map((e) =>
            e.kind === "tool_call" ? (
              <ToolCall
                key={e.id}
                entry={e}
                body={props.source.bodies[e.id]}
                tech={props.tech}
                loadBody={props.loadBody}
              />
            ) : (
              <Line key={e.id} entry={e} source={props.source} tech={props.tech} />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

const NOTE_WORDS: Record<string, string> = {
  background_started: "Background work started",
  background_completed: "Background work done",
  background_failed: "Background work failed",
  background_stopped: "Background work stopped",
  agent_restarted: "Agent restarted",
  question_answered_agent: "The agent answered for you",
  step_reminded: "Kodel reminded the agent: the step is still open",
};

/** Why the run paused (the engine's `reason`), in a person's words. */
const PAUSE_WORDS: Record<string, string> = {
  consecutive: "failed too many times in a row",
  total: "out of attempts",
  restarts: "the agent restarted too often",
  stop: "stopped as asked",
  check_broken: "a check is broken",
  environment: "the environment failed",
};

/** One line of a log: the person's words, the agent's, a call, a subagent, a mark. */
export function Line(props: {
  entry: FeedEntry;
  source: LogSource;
  tech: boolean;
  loadBody?: LoadBody | undefined;
}) {
  const { entry: e, source } = props;
  switch (e.kind) {
    case "prompt":
      return (
        <div class="tf-msg you" data-entry={e.id}>
          {e.text}
          {e.files && e.files.length > 0 ? (
            <span class="tf-files">
              {e.files.map((f) => (
                <span key={f.id} class="tf-art">
                  {f.name}
                </span>
              ))}
            </span>
          ) : null}
        </div>
      );
    case "response":
      return (
        <div class={`tf-msg${e.streaming ? " tf-live" : ""}`} data-entry={e.id}>
          <Markdown text={withoutDecisionHints(e.text ?? "")} />
        </div>
      );
    case "tool_call":
      return (
        <ToolCall
          entry={e}
          body={source.bodies[e.id]}
          tech={props.tech}
          loadBody={props.loadBody}
        />
      );
    case "reasoning":
      return (
        <div class="tf-tool faint" data-entry={e.id}>
          thought {e.duration_ms ? spanText(e.duration_ms) : ""}
        </div>
      );
    case "subagent": {
      const sub = source.subagents[e.id];
      return sub ? (
        <SubagentCard entry={e} sub={sub} tech={props.tech} loadBody={props.loadBody} />
      ) : (
        <div class={`tf-tool${e.status === "error" ? " bad" : ""}`} data-entry={e.id}>
          <span class="t">Subagent</span>
          <span class="o">{e.title}</span>
        </div>
      );
    }
    case "note":
      if (e.decision === "question_answered") {
        // The person's answer to the step's question: their words, where the question was asked.
        return (
          <div class="tf-msg you tf-answer" data-entry={e.id}>
            <span class="tf-answer-h">Your answer</span>
            {(e.text ?? "").split("\n").map((l, i) => (
              <span key={i} class="tf-answer-l">
                {l}
              </span>
            ))}
          </div>
        );
      }
      if (e.decision === "run_paused" || e.decision === "run_resumed") {
        const why = e.decision === "run_paused" ? PAUSE_WORDS[e.text ?? ""] : undefined;
        return (
          <div class="tf-sys" data-entry={e.id}>
            <span>
              {e.decision === "run_paused" ? "Run paused" : "Run resumed"}
              {why ? ` · ${why}` : ""}
            </span>
          </div>
        );
      }
      return e.decision === "agent_restarted" ? (
        <div class="tf-sys tf-restart" data-entry={e.id}>
          <span>{NOTE_WORDS[e.decision]}</span>
        </div>
      ) : (
        <div class="tf-tool faint tf-note" data-entry={e.id}>
          {NOTE_WORDS[e.decision] ?? e.decision}
          {e.text ? `: ${e.text}` : ""}
        </div>
      );
    case "turn_failed":
      return e.decision === "aborted" ? (
        <div class="tf-tool faint" data-entry={e.id}>
          stopped
        </div>
      ) : (
        <div class="tf-tool bad" data-entry={e.id}>
          <span class="o tf-wrap">
            Turn failed: {e.preview || e.error_code || "no reason given"}
          </span>
        </div>
      );
    case "pipeline_step":
      return source.bodies[e.id]?.output ? (
        <div class="tf-tool faint" data-entry={e.id}>
          {source.bodies[e.id]?.output}
        </div>
      ) : null;
    default:
      return null;
  }
}

/** Where a long finished log starts until the person asks for the rest. */
const LOG_TAIL = 40;

/**
 * A log: its lines in order, calls in series. `live`: the agent works now, its last series stays open. A finished
 * long log shows its tail, the earlier lines on a press.
 */
export function LogList(props: {
  log: readonly FeedEntry[];
  source: LogSource;
  tech: boolean;
  live?: boolean;
  loadBody?: LoadBody | undefined;
}) {
  const [all, setAll] = useState(false);
  const groups = logGroups(props.log);
  const hidden = all || props.live ? 0 : Math.max(0, groups.length - LOG_TAIL);
  const shown = groups.slice(hidden);
  return (
    <div class="tf-log">
      {hidden > 0 ? (
        <button type="button" class="tf-more" onClick={() => setAll(true)}>
          Show {hidden} earlier
        </button>
      ) : null}
      {shown.map((g, i) =>
        g.kind === "calls" ? (
          <CallSeries
            key={g.id}
            group={g}
            source={props.source}
            tech={props.tech}
            live={props.live === true && i === shown.length - 1}
            loadBody={props.loadBody}
          />
        ) : (
          <Line
            key={g.entry.id}
            entry={g.entry}
            source={props.source}
            tech={props.tech}
            loadBody={props.loadBody}
          />
        ),
      )}
    </div>
  );
}

/**
 * A subagent, a worker of a fork or an agent of another engine: a card with its own log, the person does not talk to
 * it. While it works its body is a tail of fixed height that keeps to the bottom, so several of them do not push the
 * feed at each event; finished, it folds to its title and result and opens to the whole log.
 */
export function SubagentCard(props: {
  entry: FeedEntry;
  sub: SubagentView;
  tech: boolean;
  loadBody?: LoadBody | undefined;
  /** The card is a step's (a worker): its name and hue come from the step. */
  title?: string;
}) {
  const { sub } = props;
  const running = sub.status === "running";
  const [toggled, setToggled] = useState<boolean | undefined>();
  const open = toggled ?? (running || sub.status === "failed");
  const [prompt, setPrompt] = useState(false);
  const tail = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const calls = sub.log.filter((e) => e.kind === "tool_call").length;
  useLayoutEffect(() => {
    const box = tail.current;
    if (box && running && stuck.current) box.scrollTop = box.scrollHeight;
  });
  useEffect(() => {
    if (!running) stuck.current = true;
  }, [running]);
  const badge = sub.worker ? "Worker" : "Subagent";
  return (
    <div
      class={`tf-sub ${sub.status}${open ? " open" : ""}`}
      data-entry={props.entry.id}
      data-subagent={sub.worker ? "worker" : "subagent"}
    >
      <button type="button" class="tf-subh" aria-expanded={open} onClick={() => setToggled(!open)}>
        <span class="tf-fold" aria-hidden="true" />
        <span class={`tf-dot ${sub.status}`} aria-hidden="true" />
        <span class="tf-subn">{props.title ?? sub.title}</span>
        <span class="tf-badge">{badge}</span>
        <span class="tf-subs">
          {running
            ? (lastSaid(sub.log) ?? "Working…")
            : sub.summary
              ? lastLine(sub.summary)
              : sub.status === "failed"
                ? "Failed"
                : "Done"}
        </span>
        <span class="tf-dur">
          {calls > 0 ? `${calls} ${calls === 1 ? "call" : "calls"}` : ""}
          {sub.durationMs ? ` · ${spanText(sub.durationMs)}` : ""}
        </span>
      </button>
      {open ? (
        <div class="tf-subb">
          {sub.prompt ? (
            <div class={`tf-given${prompt ? " open" : ""}`}>
              <button
                type="button"
                class="tf-tool tf-givenh"
                aria-expanded={prompt}
                onClick={() => setPrompt(!prompt)}
              >
                <span class="tf-fold" aria-hidden="true" />
                <span class="o">Task given · {lastLine(sub.prompt.split("\n")[0])}</span>
              </button>
              {prompt ? <pre class="tf-givenb">{sub.prompt}</pre> : null}
            </div>
          ) : null}
          <div
            ref={tail}
            class={`tf-subtail${running ? " live" : ""}`}
            onScroll={(ev) => {
              const b = ev.currentTarget as HTMLDivElement;
              stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24;
            }}
          >
            {sub.log.length === 0 ? (
              <div class="tf-tool faint">{running ? "Starting…" : "Its log was not kept."}</div>
            ) : (
              <LogList
                log={sub.log}
                source={{ bodies: sub.bodies, subagents: sub.subagents ?? {} }}
                tech={props.tech}
                live={running}
                loadBody={props.loadBody}
              />
            )}
            {running && !sub.log.at(-1)?.streaming ? (
              <div class="tf-tool faint">
                <Typing />
              </div>
            ) : null}
          </div>
          {sub.summary ? (
            <div class="tf-result">
              <div class="tf-rh">Result</div>
              <div class="tf-sum">
                <Markdown text={withoutDecisionHints(sub.summary)} />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The last thing an agent said or did, for a folded card's row. */
function lastSaid(log: readonly FeedEntry[]): string | undefined {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (!e) continue;
    if (e.kind === "response" && e.text) return lastLine(e.text);
    if (e.kind === "tool_call")
      return `${toolLabel(e.tool_name)} ${e.file_path ?? e.preview ?? ""}`.trim();
  }
  return undefined;
}
