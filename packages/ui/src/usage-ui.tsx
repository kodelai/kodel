/** @jsxImportSource preact */
/**
 * What a person sees of usage data (`docs/telemetry.md`): the question at the foot of the left column, the page that
 * says what is sent, and the section of the node's settings.
 */
import { type UsageEvent, type UsageView, usageOn } from "@kodel-ai/node-client/telemetry";
import { useEffect, useState } from "preact/hooks";
import { usePlatform } from "./context";
import { CopyIconButton } from "./github-sign-in";
import { Row, SectionHead } from "./settings-frame";
import { useUsage } from "./usage";
import { askWords, blockedWords, browserOn, eventLine } from "./usage-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const useNames = () => {
  const platform = usePlatform();
  const desktop = useUsage().view?.machine !== undefined;
  return {
    node: platform.nodeName ?? "this node",
    app: desktop ? "this computer" : "this browser",
  };
};

const upper = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

/** The two answers, alike: neither is picked for the person. */
function Answers(props: { onDone?: () => void }) {
  const usage = useUsage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const say = (on: boolean) => {
    setBusy(true);
    setError(undefined);
    usage.answer(on).then(
      () => {
        setBusy(false);
        props.onDone?.();
      },
      (e) => {
        setBusy(false);
        setError(messageOf(e));
      },
    );
  };
  return (
    <>
      <div class="ud-two">
        <button
          type="button"
          class="ws-btn"
          data-usage="no"
          disabled={busy}
          onClick={() => say(false)}
        >
          Don't share
        </button>
        <button
          type="button"
          class="ws-btn"
          data-usage="yes"
          disabled={busy}
          onClick={() => say(true)}
        >
          Share
        </button>
      </div>
      {error === undefined ? null : <p class="ws-bad">{error}</p>}
    </>
  );
}

/** The question, until it is answered; then one line, until another place opens. */
export function UsageAsk() {
  const usage = useUsage();
  const names = useNames();
  const { ask } = usage;
  if (ask === undefined) {
    if (!usage.thanks) return null;
    return (
      <div class="ud-side" id="usage-thanks" role="status">
        <span>
          Usage data is on.{" "}
          <a class="ud-link" href="#/node/usage" data-track="usage_settings">
            Settings
          </a>
        </span>
      </div>
    );
  }
  const words = askWords(ask, names.node, names.app);
  return (
    <section class="ud-side" id="usage-ask" aria-label="Usage data">
      <div>
        <b>{words.title}</b>
        <p>{words.text}</p>
      </div>
      <Answers />
      <a class="ud-link" href="#/usage" data-track="usage_details">
        What is sent
      </a>
    </section>
  );
}

const SENT = [
  "Screens and actions you use",
  "Error codes and timings",
  "Run totals, once a day",
  "Version, OS, language",
  "A random ID",
];
const NEVER = [
  "Code and prompts",
  "Task and error text",
  "Paths, project and branch names",
  "Email",
  "Keys and secrets",
];

export function UsageLists() {
  const list = (title: string, items: string[]) => (
    <div class="ud-list">
      <b>{title}</b>
      <ul>
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
  return (
    <div class="ud-lists">
      {list("Sent", SENT)}
      {list("Never sent", NEVER)}
    </div>
  );
}

const KEPT =
  "Linked to a random ID. Kept in the EU for 12 months. Turn it off in Settings to delete it.";

const EXAMPLE = {
  id: "019b5a6e-3c1f-7d42-9a10-5e7b0c2d8f61",
  seq: 42,
  time: "2026-12-26T11:32:04.120Z",
  name: "action_done",
  source: "ui",
  session_id: "019b5a60-11aa-7c03-8b55-90de12f4a7c8",
  screen: "work",
  context: {
    client: "web",
    app_version: "0.5.0-beta.1",
    channel: "beta",
    os: "macos",
    locale: "en",
  },
  props: { action: "gate_decide", choice: "approved", ms: 180 },
};

/** "What is sent": the lists and one event as it goes, with the answer beside it while there is a question. */
export function UsageDetails(props: { onBack: () => void }) {
  const { ask } = useUsage();
  return (
    <div class="ws-ap ud-details" id="usage-details">
      <div class="ws-ap-top">
        <h1>What is sent</h1>
        <p class="ws-faint">{KEPT}</p>
      </div>
      <UsageLists />
      <div>
        <h3 class="ud-h">Example</h3>
        <pre class="ud-json">{JSON.stringify(EXAMPLE, null, 2)}</pre>
      </div>
      {ask === undefined ? null : <Answers onDone={props.onBack} />}
      <button type="button" class="ws-btn quiet" id="usage-back" onClick={props.onBack}>
        Back
      </button>
    </div>
  );
}

/** The desktop's first screen, before anything is set up. */
export function UsageFirstRun(props: { drag: boolean }) {
  const [details, setDetails] = useState(false);
  return (
    <div class="ws-solo ws-ap-place" id="usage-first" data-tauri-drag-region>
      {props.drag ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      {details ? (
        <UsageDetails onBack={() => setDetails(false)} />
      ) : (
        <div class="ws-ap ud-first">
          <div class="ws-ap-top">
            <h1>Help improve Kodel?</h1>
            <p class="ws-faint">Share how you use Kodel, linked to a random ID.</p>
          </div>
          <UsageLists />
          <Answers />
          <p class="ud-foot">
            Kept in the EU for 12 months. Turn it off in Settings to delete it.{" "}
            <button
              type="button"
              class="ud-link"
              data-track="usage_details"
              onClick={() => setDetails(true)}
            >
              Details
            </button>
          </p>
        </div>
      )}
    </div>
  );
}

const RUNS_TIP = "How many runs ended how, their timings and error codes. Once a day.";
const APP_TIP = "Screens, actions and error codes.";
const ID_TIP = "Send it to us to delete the data if this browser or computer is gone.";

/** `device <id> (<name>)` as the node keeps it: the name is what a person knows. */
const whoOf = (by: string) => /^device \S+ \((.+)\)$/.exec(by)?.[1] ?? by;

const timeOf = (time: string) =>
  new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function Sent(props: { events: readonly UsageEvent[] }) {
  const [open, setOpen] = useState(false);
  if (props.events.length === 0) return null;
  return (
    <section>
      <h3 class="ud-h">
        Last sent
        <button
          type="button"
          class="ud-link ws-faint"
          id="usage-json"
          data-track="usage_json"
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide JSON" : "Show JSON"}
        </button>
      </h3>
      {open ? (
        <pre class="ud-json">{JSON.stringify(props.events, null, 2)}</pre>
      ) : (
        <div class="ud-sent">
          {props.events.slice(0, 10).map((e) => (
            <div class="ud-ev" key={e.id}>
              <span>{timeOf(e.time)}</span>
              <span class="ws-mono">{e.name}</span>
              <span>{eventLine(e)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

interface SwitchLine {
  id: "node" | "app";
  label: string;
  tip: string;
  on: boolean;
  note: string;
  blocked: string | undefined;
  installId: string | undefined;
}

/** The node's settings, "Usage data": who shares, under which id, and what went last. */
export function UsageSettingsSection() {
  const usage = useUsage();
  const names = useNames();
  const [draft, setDraft] = useState<Partial<Record<SwitchLine["id"], boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => void usage.refresh(), []);
  const state = usage.view;
  const { node, machine, browser, single } = state ?? { single: false };
  if (node === undefined && machine === undefined)
    return (
      <>
        <SectionHead title="Usage data" />
        <p class="ws-faint">This node does not have these settings: update kodel on its machine.</p>
      </>
    );

  const nodeShares = node !== undefined && usageOn(node);
  const lines: SwitchLine[] = [];
  if (!single && node !== undefined)
    lines.push({
      id: "node",
      label: "Run totals",
      tip: RUNS_TIP,
      on: node.consent === "on",
      note: names.node,
      blocked: blockedWords(node),
      installId: node.install_id,
    });
  if (machine !== undefined)
    lines.push({
      id: "app",
      label: single ? "Share usage data" : "App activity",
      tip: single ? `${APP_TIP} ${RUNS_TIP}` : APP_TIP,
      on: machine.consent === "on",
      note: single ? "App and node" : "This computer",
      blocked: blockedWords(machine),
      installId: machine.install_id,
    });
  else if (browser !== undefined)
    lines.push({
      id: "app",
      label: "App activity",
      tip: APP_TIP,
      on: browser.consent === "on",
      note:
        browserOn(browser) && !nodeShares && node?.blocked === undefined
          ? `Paused: ${names.node} is off`
          : "This browser",
      // What was agreed to can always be taken back, whatever the node says.
      blocked: browser.consent === "on" ? undefined : blockedWords(node),
      installId: browser.install_id,
    });

  const shownOf = (line: SwitchLine) => draft[line.id] ?? line.on;
  const changed = lines.filter((l) => shownOf(l) !== l.on);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    const failed: string[] = [];
    // Each on its own: a node that does not answer must not hold back this browser's no.
    for (const line of changed) {
      try {
        if (line.id === "node") await usage.decideNode(shownOf(line));
        else await usage.decideApp(shownOf(line));
        setDraft(({ [line.id]: _done, ...rest }) => rest);
      } catch (e) {
        failed.push(messageOf(e));
      }
    }
    setSaved(failed.length === 0);
    if (failed.length > 0) {
      setError(failed.join(" "));
      void usage.refresh();
    }
    setBusy(false);
  };

  const decided = (single ? machine : node)?.decided;
  const deleting =
    node?.deleting === true || machine?.deleting === true || (browser?.deletes.length ?? 0) > 0;
  const events = [
    ...[...usage.tracker.sent()].reverse(),
    ...((single ? machine : node)?.last === undefined
      ? []
      : [((single ? machine : node) as UsageView & { last: { event: UsageEvent } }).last.event]),
  ];
  return (
    <form
      id="ws-set-usage"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed.length > 0 && !busy) void save();
      }}
    >
      <SectionHead
        title="Usage data"
        lead={single ? "What this computer shares." : `What ${names.node} and ${names.app} share.`}
      >
        <span class="ws-faint" id="usage-saved">
          {changed.length > 0 ? "Not saved yet" : saved ? "Saved." : ""}
        </span>
        <button
          type="submit"
          class="ws-btn primary"
          id="usage-save"
          disabled={changed.length === 0 || busy}
          title={changed.length === 0 ? "Nothing changed" : ""}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </SectionHead>
      {error === undefined ? null : <p class="ws-bad ws-set-note">{error}</p>}
      <section class="ws-set-sec">
        {lines.map((line) => (
          <div key={line.id} data-usage-line={line.id}>
            <Row name={line.label} tip={line.tip}>
              <input
                type="checkbox"
                class="ws-switch"
                aria-label={line.label}
                checked={shownOf(line)}
                // A switch that is on can be turned off whatever blocks it.
                disabled={busy || (line.blocked !== undefined && !line.on)}
                onChange={(e) => {
                  setSaved(false);
                  setDraft({ ...draft, [line.id]: (e.target as HTMLInputElement).checked });
                }}
              />
              <span class="ws-src">{line.blocked ?? line.note}</span>
              {line.on && !shownOf(line) ? (
                <span class="uc-warn">Stops sending and deletes what was sent under this ID.</span>
              ) : null}
            </Row>
            {line.installId === undefined ? null : (
              <Row
                name={
                  lines.length > 1 ? `ID of ${line.id === "node" ? names.node : names.app}` : "ID"
                }
                tip={ID_TIP}
              >
                <span class="ws-mono ud-id">{line.installId}</span>
                <CopyIconButton text={line.installId} label="Copy the ID" />
              </Row>
            )}
          </div>
        ))}
      </section>
      {decided === undefined ? null : (
        <p class="ws-faint ud-who">
          {single ? "Turned" : `${upper(names.node)} turned`}{" "}
          {(single ? machine : node)?.consent === "on" ? "on" : "off"} by {whoOf(decided.by)},{" "}
          {new Date(decided.at).toLocaleDateString([], { day: "numeric", month: "short" })}
        </p>
      )}
      {deleting ? <p class="ws-faint ud-who">Deleting what was sent before…</p> : null}
      <Sent events={events} />
      <section>
        <h3 class="ud-h">What is sent</h3>
        <UsageLists />
        <p class="ws-faint ud-who">{KEPT}</p>
      </section>
    </form>
  );
}

/** Under a manager's proposal to turn usage data on: the consent the person gives by accepting it. */
export function UsageProposalNote() {
  return (
    <p class="ud-note">
      {KEPT} Never code, prompts, task text or project names.{" "}
      <a class="ud-link" href="#/usage" data-track="usage_details">
        What is sent
      </a>
    </p>
  );
}
