/** @jsxImportSource preact */
/**
 * The task sources of a project in its settings (TASK-PC62, `docs/plugins.md`, `docs/ui.md`): one card per source,
 * the local tracker and each tracker plugin, with whether it works and what is common to the tasks of every source
 * (the agent's rights, autostart, the filters and order of the selection); and adding a source in steps, GitHub
 * (bundled with kodel) first. What belongs to the plugin itself (its address, space, token, sign-ins, trust and
 * updates) is on the plugin's screen, which "Plugin" opens beside (part 9 of the plugin api; decision 7).
 */
import type {
  AddPluginInput,
  PluginAuthWaitView,
  PluginDoctorEntryView,
  PluginDoctorView,
  PluginsView,
  PluginView,
  SourceAutostart,
  SourcePoliciesInput,
  SourcePolicyView,
  SourceQueryTargetInput,
  SourceSelectionView,
  TaskSourcePolicy,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { PENDING_SOURCE_KEY } from "./board-model";
import { useClient } from "./context";
import { Picker } from "./picker";
import { ADD_SOURCE_EVENT, openPluginWindow, PLUGIN_CHANGED_EVENT } from "./plugin-screen";
import {
  agentMay,
  agentPolicy,
  autostartOf,
  BUILTIN_GITHUB,
  NEW_SOURCE_POLICY,
  problemText,
  readOnly,
  sourceBadge,
  sourceOrigin,
  sourceTitle,
} from "./plugins-model";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip, SectionHead } from "./settings-frame";
import {
  defaultForm,
  formChanged,
  formOf,
  formProblems,
  githubRepoOf,
  type SelectionForm,
  storedOf,
  trackerTiles,
} from "./source-form-model";
import { SelectionBlocks, useSourceFields } from "./source-selection";
import { Switch } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const AGENT_CREATES = "Agent creates tasks";
const AGENT_CREATES_HELP = "The agent may add tasks to this tracker. You always may.";
const AGENT_MOVES = "Agent moves their status";
const AGENT_MOVES_HELP =
  "The agent, and the runs of its tasks, may mark them in progress and done. You always may.";
const AUTOSTART = "Autostart";
const AUTOSTART_HELP =
  "Which of its tasks the node starts without you. The others wait in the backlog until you start them.";
const READ_ONLY_WHY = "Kodel only reads this tracker: turn that off under More settings";

const STARTS: { value: "off" | "all" | "labels"; label: string; note: string }[] = [
  { value: "off", label: "No task", note: "You start each task" },
  { value: "all", label: "Every task", note: "As soon as there is room" },
  { value: "labels", label: "Tasks with labels", note: "Only the tasks that carry them" },
];

export function PluginsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [view, setView] = useState<PluginsView | undefined>(undefined);
  const [doctor, setDoctor] = useState<PluginDoctorView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string | undefined>(undefined);

  /** What keeps each trusted plugin from starting: its token or sign-in, set on its screen. */
  const [waits, setWaits] = useState<Record<string, PluginAuthWaitView[]>>({});
  const load = () => {
    api.pluginDoctor(project).then(setDoctor, () => setDoctor(undefined));
    return api.plugins(project).then(
      (v) => {
        setView(v);
        setError(undefined);
        const trusted = v.plugins.filter((p) => p.state === "trusted");
        void Promise.all(
          trusted.map((p) =>
            api.pluginAuth(project, p.id).then(
              (a) => [p.id, a.waits] as const,
              () => [p.id, []] as const,
            ),
          ),
        ).then((list) => setWaits(Object.fromEntries(list)));
      },
      (e) => setError(messageOf(e)),
    );
  };
  const [addKind, setAddKind] = useState<Kind | undefined>(undefined);
  // A change on a plugin's screen (trust, a token, an update) changes what its source card says.
  useEffect(() => {
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ project: string }>).detail?.project === project) void load();
    };
    window.addEventListener(PLUGIN_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PLUGIN_CHANGED_EVENT, onChanged);
  }, [project]);
  // The GitHub plugin's "Turn on" of its Tasks row, while these sources are already shown.
  useEffect(() => {
    const onAdd = (e: Event) => {
      const d = (e as CustomEvent<{ project: string; kind: Kind }>).detail;
      if (d?.project !== project) return;
      try {
        sessionStorage.removeItem(PENDING_SOURCE_KEY);
      } catch {
        // Nothing was left.
      }
      setAddKind(d.kind);
      setAdding(true);
    };
    window.addEventListener(ADD_SOURCE_EVENT, onAdd);
    return () => window.removeEventListener(ADD_SOURCE_EVENT, onAdd);
  }, [project]);
  useEffect(() => {
    setView(undefined);
    setDoctor(undefined);
    setAdding(false);
    setAddKind(undefined);
    setPicked(undefined);
    void load();
    // The board's "Connect a tracker" leaves the tracker the person picked: open its form at once.
    try {
      const pending = JSON.parse(sessionStorage.getItem(PENDING_SOURCE_KEY) ?? "null") as {
        project?: string;
        kind?: Kind;
      } | null;
      if (pending?.project === project && pending.kind !== undefined) {
        sessionStorage.removeItem(PENDING_SOURCE_KEY);
        setAddKind(pending.kind);
        setAdding(true);
      }
    } catch {
      // Nothing was left.
    }
  }, [project]);

  /** Runs a change and reads the sources again; the error stays with the card that made it. */
  const act = async (work: () => Promise<unknown>): Promise<string | undefined> => {
    setBusy(true);
    try {
      await work();
      await load();
      return undefined;
    } catch (e) {
      return messageOf(e);
    } finally {
      setBusy(false);
    }
  };

  const sources = view?.sources ?? [];
  const hasGithub = (view?.plugins ?? []).some((p) => p.from === BUILTIN_GITHUB);
  /** Every source in the list, the local one first, each with what its card needs. */
  const entries: SourceEntry[] = [
    ...sources
      .filter((s) => s.kind === "local")
      .map((s) => ({ key: s.name, source: s, badge: sourceBadge(undefined, undefined) })),
    ...(view?.plugins ?? []).map((p) => {
      const d = doctor?.plugins.find((x) => x.id === p.id);
      return {
        key: p.id,
        plugin: p,
        ...(d === undefined ? {} : { doctor: d }),
        badge: sourceBadge(p, d, waits[p.id]),
        source: sources.find((s) => s.kind === `plugin:${p.id}`) ?? {
          name: p.source,
          kind: `plugin:${p.id}`,
          policies: p.policies ?? {
            create: "off" as const,
            transition: "off" as const,
            autostart: "off" as const,
            from: "node" as const,
          },
        },
      };
    }),
  ];
  // The one the person picked; else the first that needs them; else the first.
  const open = adding
    ? undefined
    : (entries.find((e) => e.key === picked) ??
      entries.find((e) => e.badge.tone !== "ok") ??
      entries[0]);

  return (
    <section class="ws-set-sec ws-src" id="ws-set-plugins">
      <SectionHead
        title="Task sources"
        lead="Where the project's tasks come from, and what each may do."
      />
      {error !== undefined ? (
        <p class="ws-bad" id="ws-plugins-error">
          {error}
        </p>
      ) : null}
      {view === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the task sources…</p>
        ) : null
      ) : (
        <div class="ws-src-split" id="ws-plugins">
          <nav class="ws-src-nav" aria-label="Task sources">
            {entries.map((e) => (
              <button
                key={e.key}
                type="button"
                class="ws-src-pickrow"
                data-source={e.source.name}
                aria-current={open?.key === e.key ? "true" : undefined}
                onClick={() => {
                  setAdding(false);
                  setPicked(e.key);
                }}
              >
                <span class={`ws-src-dot t-${e.badge.tone}`} title={e.badge.text} />
                <span class="ws-src-pickname">{sourceTitle(e.source, e.plugin)}</span>
              </button>
            ))}
            <button
              type="button"
              class="ws-src-pickrow add"
              id="ws-source-add-open"
              aria-current={adding ? "true" : undefined}
              onClick={() => setAdding(true)}
            >
              <span class="ws-src-plus" aria-hidden="true">
                +
              </span>
              <span class="ws-src-pickname">Add a source</span>
            </button>
          </nav>
          <div class="ws-src-detail">
            {adding ? (
              <AddSource
                project={project}
                {...(addKind === undefined ? {} : { kind: addKind })}
                busy={busy}
                hasGithub={hasGithub}
                onCancel={() => {
                  setAdding(false);
                  setAddKind(undefined);
                }}
                onAdd={async (input, autostart) => {
                  let id: string | undefined;
                  const failed = await act(async () => {
                    const added = await api.addPlugin(project, input);
                    id = added.id;
                    if (autostart !== "off")
                      await api.setSourcePolicies(project, input.name ?? added.source, {
                        autostart,
                      });
                  });
                  if (failed === undefined) {
                    setAdding(false);
                    if (id !== undefined) setPicked(id);
                    // An open plugin panel (GitHub's "Where it works") reads its project again.
                    window.dispatchEvent(
                      new CustomEvent<{ project: string }>(PLUGIN_CHANGED_EVENT, {
                        detail: { project },
                      }),
                    );
                  }
                  return failed;
                }}
              />
            ) : open === undefined ? null : open.plugin === undefined ? (
              <SourceCard
                key={open.key}
                project={project}
                source={open.source}
                labels={true}
                busy={busy}
                onSave={async (input, selection) => {
                  if (selection !== undefined) {
                    const failed = await act(() =>
                      api.setSourceSelection(project, open.source.name, selection),
                    );
                    if (failed !== undefined) return failed;
                  }
                  return input === undefined
                    ? undefined
                    : act(() => api.setSourcePolicies(project, open.source.name, input));
                }}
              />
            ) : (
              <SourceCard
                key={open.key}
                project={project}
                source={open.source}
                plugin={open.plugin}
                {...(open.doctor === undefined ? {} : { doctor: open.doctor })}
                badge={open.badge}
                labels={open.plugin.labels === true}
                busy={busy}
                onSave={async (input, selection) => {
                  const p = open.plugin as PluginView;
                  if (selection !== undefined) {
                    const failed = await act(() =>
                      api.setSourceSelection(project, p.source, selection),
                    );
                    if (failed !== undefined) return failed;
                  }
                  return input === undefined
                    ? undefined
                    : act(() => api.setSourcePolicies(project, p.source, input));
                }}
                onRemove={async () => {
                  const failed = await act(() => api.removePlugin(project, open.key));
                  if (failed === undefined) setPicked(undefined);
                  return failed;
                }}
              />
            )}
            {view.plugins.length === 0 && !adding ? (
              <p class="ws-src-empty" id="ws-plugins-none">
                Tasks are kept by kodel only. Add GitHub, or another tracker, to work on its issues
                too.
              </p>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

interface SourceEntry {
  key: string;
  source: SourcePolicyView;
  plugin?: PluginView;
  doctor?: PluginDoctorEntryView;
  badge: { text: string; tone: string };
}

type Starts = "off" | "all" | "labels";

/** The form of the autostart a source has now. */
function startsOf(a: SourceAutostart): {
  choice: Starts;
  labels: string;
  match: "any" | "all";
  status: string;
} {
  return typeof a === "object"
    ? { choice: "labels", labels: a.labels.join(", "), match: a.match, status: a.status ?? "" }
    : { choice: a, labels: "", match: "any", status: "" };
}

function SourceCard(props: {
  project: string;
  source: SourcePolicyView;
  plugin?: PluginView;
  doctor?: PluginDoctorEntryView;
  /** Its badge as the list worked it out (with the waits of its plugin's screen). */
  badge?: { text: string; tone: string };
  labels: boolean;
  busy: boolean;
  /** Saves what changed: the policies and the selection; the error, if any. */
  onSave(
    input: SourcePoliciesInput | undefined,
    selection?: SourceSelectionView,
  ): Promise<string | undefined>;
  onRemove?(): Promise<string | undefined>;
}) {
  const p = props.plugin;
  const policies = props.source.policies;
  const was = startsOf(policies.autostart);
  const [create, setCreate] = useState<TaskSourcePolicy>(policies.create);
  const [transition, setTransition] = useState<TaskSourcePolicy>(policies.transition);
  const [choice, setChoice] = useState<Starts>(was.choice);
  const [labels, setLabels] = useState(was.labels);
  const [match, setMatch] = useState<"any" | "all">(was.match);
  const [status, setStatus] = useState(was.status);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  // The local tracker always filters; a plugin when its tracker says so and it is on.
  const filters = p === undefined || (p.query === true && p.state === "trusted");
  const target: SourceQueryTargetInput = { source: props.source.name };
  const queried = useSourceFields(props.project, filters ? target : undefined);
  const savedForm = formOf(props.source.select);
  const [form, setForm] = useState<SelectionForm>(savedForm);

  const reset = () => {
    setForm(formOf(props.source.select));
    setCreate(policies.create);
    setTransition(policies.transition);
    setChoice(was.choice);
    setLabels(was.labels);
    setMatch(was.match);
    setStatus(was.status);
    setError(undefined);
  };
  useEffect(reset, [JSON.stringify(policies), JSON.stringify(props.source.select ?? {})]);

  const autostart = autostartOf(choice, labels, match, status);
  const policiesChanged =
    create !== policies.create ||
    transition !== policies.transition ||
    JSON.stringify(autostart) !== JSON.stringify(policies.autostart);
  const selectionChanged = filters && formChanged(form, savedForm);
  const problems = filters ? formProblems(form, queried.fields) : {};
  const dirty = policiesChanged || selectionChanged;
  const why =
    autostart === undefined
      ? "Name at least one label"
      : selectionChanged && Object.keys(problems).length > 0
        ? "A filter needs attention"
        : !dirty
          ? "Nothing changed"
          : props.busy
            ? "Saving…"
            : undefined;
  const locked = readOnly(create, transition);
  const badge = props.badge ?? sourceBadge(p, props.doctor);
  const notices = (props.doctor?.problems ?? []).filter((x) => x.kind !== "untrusted");

  const run = async (work: (() => Promise<string | undefined>) | undefined) => {
    if (work === undefined) return;
    setError(undefined);
    setError(await work());
  };

  return (
    <article
      class="ws-src-card"
      data-source={props.source.name}
      data-plugin={p?.id}
      data-state={p?.state ?? "local"}
    >
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{sourceTitle(props.source, p)}</b>
          <span class="ws-src-origin">{sourceOrigin(props.source, p)}</span>
        </div>
        <span class={`ws-src-badge t-${badge.tone}`} data-badge={badge.tone}>
          <span class="ws-src-dot" />
          {badge.text}
        </span>
      </div>

      {p?.problem && p.state === "broken" ? <Notice tone="bad">{p.problem.message}</Notice> : null}
      {notices.map((x) => (
        <Notice key={`${x.kind}:${x.message}`} tone="bad">
          <span title={x.message}>{problemText(x.message)}</span>
          {x.kind === "sign_in" || /sign-in|sign in/i.test(x.message) ? (
            <a class="ws-btn" href="#/node/github">
              Open the node's GitHub sign-in
            </a>
          ) : x.kind === "secrets" ? (
            <button
              type="button"
              class="ws-btn"
              onClick={() => openPluginWindow(props.project, p?.id ?? "")}
            >
              Set them on the plugin's screen
            </button>
          ) : null}
        </Notice>
      ))}
      {p?.state === "trusted" &&
      badge.tone === "wait" &&
      !notices.some((x) => x.kind === "secrets") ? (
        <Notice tone="wait">
          <span>
            {badge.text === "Needs sign-in"
              ? "It does not start until you sign in, on the plugin's screen."
              : "It does not start until you set its token, on the plugin's screen."}
          </span>
          <button
            type="button"
            class="ws-btn primary"
            data-open-plugin={p.id}
            onClick={() => openPluginWindow(props.project, p.id)}
          >
            {badge.text === "Needs sign-in" ? "Sign in" : "Set the token"}
          </button>
        </Notice>
      ) : null}
      {p && (p.state === "untrusted" || p.state === "changed") ? (
        <Notice tone="wait">
          <span>
            {p.state === "changed"
              ? `Its ${(p.changed ?? ["code"]).join(", ")} changed since you turned it on, so it is off.`
              : "It is off until you read what it may do and trust it."}
          </span>
          <button
            type="button"
            class="ws-btn primary"
            data-open-plugin={p.id}
            onClick={() => openPluginWindow(props.project, p.id)}
          >
            Review and trust
          </button>
        </Notice>
      ) : null}

      <form
        class="ws-src-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (why !== undefined) return;
          void run(() =>
            props.onSave(
              policiesChanged ? { create, transition, autostart } : undefined,
              selectionChanged ? storedOf(form, queried.fields) : undefined,
            ),
          );
        }}
      >
        {filters ? (
          <SelectionBlocks
            project={props.project}
            target={target}
            {...(queried.fields === undefined ? {} : { fields: queried.fields })}
            {...(queried.error === undefined ? {} : { fieldsError: queried.error })}
            loading={queried.loading}
            noun={p === undefined ? "tasks" : "issues"}
            sourceName={p === undefined ? "kodel's tasks" : `the ${sourceTitle(props.source, p)}`}
            form={form}
            {...(props.source.select === undefined ? {} : { saved: props.source.select })}
            problems={problems}
            onChange={setForm}
          />
        ) : p !== undefined && p.query === true ? (
          <p class="ws-src-help ws-src-nofilters">Filters can be chosen once the plugin is on.</p>
        ) : null}
        <div class="ws-src-blockhead ws-src-rightshead">
          <div>
            <h4>Agent rights</h4>
            <p class="ws-src-help">What the agent may change in the tracker. You always may.</p>
          </div>
        </div>
        <Field label={AGENT_CREATES} help={AGENT_CREATES_HELP}>
          <Switch
            label={AGENT_CREATES}
            checked={agentMay(create)}
            disabled={locked}
            title={locked ? READ_ONLY_WHY : undefined}
            onChange={(on) => setCreate(agentPolicy(on))}
          />
        </Field>
        <Field label={AGENT_MOVES} help={AGENT_MOVES_HELP}>
          <Switch
            label={AGENT_MOVES}
            checked={agentMay(transition)}
            disabled={locked}
            title={locked ? READ_ONLY_WHY : undefined}
            onChange={(on) => setTransition(agentPolicy(on))}
          />
        </Field>
        <Field label={AUTOSTART} help={AUTOSTART_HELP}>
          <Picker
            class="ws-src-pick"
            label={AUTOSTART}
            value={choice}
            options={STARTS.map((s) =>
              s.value === "labels" && !props.labels
                ? { ...s, note: "Its tracker keeps no labels" }
                : s,
            )}
            onChange={(v) => {
              if (v === "labels" && !props.labels) return;
              setChoice(v as Starts);
            }}
          />
        </Field>
        {choice === "labels" ? (
          <>
            <Field label="Labels" help="Separated by commas, for example: kodel, ready.">
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Labels"
                value={labels}
                {...PLAIN_TEXT}
                onInput={(e) => setLabels((e.target as HTMLInputElement).value)}
              />
            </Field>
            <Field label="A task needs">
              <fieldset class="ws-seg" aria-label="Which labels a task needs">
                <button
                  type="button"
                  aria-pressed={match === "any"}
                  onClick={() => setMatch("any")}
                >
                  Any of them
                </button>
                <button
                  type="button"
                  aria-pressed={match === "all"}
                  onClick={() => setMatch("all")}
                >
                  All of them
                </button>
              </fieldset>
            </Field>
            <Field label="Only in status" help="Leave empty for any status.">
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Only in status"
                value={status}
                {...PLAIN_TEXT}
                onInput={(e) => setStatus((e.target as HTMLInputElement).value)}
              />
            </Field>
          </>
        ) : null}
        {p ? (
          <div class="ws-src-more">
            <button
              type="button"
              class="ws-src-disclose"
              aria-expanded={more}
              onClick={() => setMore(!more)}
            >
              <span class={`ws-src-caret ${more ? "open" : ""}`} aria-hidden="true" />
              More settings
            </button>
            {more ? (
              <Field
                label="Read only"
                help="Kodel never writes to this tracker: neither you nor the agent create tasks or move their status from kodel. The tracker's own page still can."
              >
                <Switch
                  label="Read only"
                  checked={locked}
                  onChange={(on) => {
                    setCreate(on ? "off" : "person");
                    setTransition(on ? "off" : "person");
                  }}
                />
              </Field>
            ) : null}
          </div>
        ) : null}

        {error !== undefined ? <p class="ws-bad ws-src-error">{error}</p> : null}

        <div class="ws-src-foot">
          <div class="ws-src-acts">
            <button
              type="submit"
              class="ws-btn primary"
              disabled={why !== undefined}
              title={why ?? ""}
            >
              Save
            </button>
            {dirty ? (
              <button type="button" class="ws-btn" onClick={reset}>
                Undo changes
              </button>
            ) : null}
            {why !== undefined && dirty ? <span class="ws-src-why">{why}</span> : null}
          </div>
          {p ? (
            <div class="ws-src-acts">
              <button
                type="button"
                class="ws-btn"
                id={`ws-open-plugin-${p.id}`}
                data-open-plugin={p.id}
                title="Its address, token, sign-ins, trust and updates"
                onClick={() => openPluginWindow(props.project, p.id)}
              >
                Plugin →
              </button>
              <button
                type="button"
                class="ws-btn quiet"
                disabled={props.busy}
                onClick={() => {
                  if (
                    globalThis.confirm?.(
                      `Remove ${sourceTitle(props.source, p)} from this project? Its tasks stay in the tracker; the project stops reading them.`,
                    ) ??
                    true
                  )
                    void run(props.onRemove);
                }}
              >
                Remove
              </button>
            </div>
          ) : null}
        </div>
      </form>
    </article>
  );
}

function Notice(props: { tone: "bad" | "wait"; children: ComponentChildren }) {
  return <div class={`ws-src-notice t-${props.tone}`}>{props.children}</div>;
}

function Field(props: { label: string; help?: string; children: ComponentChildren }) {
  return (
    <div class="ws-src-field">
      <div class="ws-src-label">
        <span>{props.label}</span>
        {props.help ? <InfoTip tip={props.help} /> : null}
      </div>
      <div class="ws-src-ctl">{props.children}</div>
    </div>
  );
}

type Kind = "github" | "git" | "folder";

/**
 * The first step of adding a source, here and on an empty board: the trackers kodel reads (GitHub now, the others
 * later), a plugin to build for another one, and a plugin the person already has.
 */
export function TrackerPicker(props: {
  repo: string | undefined;
  signedIn: boolean | undefined;
  hasGithub: boolean;
  onPick(kind: Kind): void;
  onBack?(): void;
}) {
  const tiles = trackerTiles(props);
  return (
    <div class="ws-src-picker" id="ws-tracker-picker">
      <fieldset class="ws-src-kinds" aria-label="Which tracker">
        {tiles.map((t) => (
          <button
            key={t.id}
            type="button"
            class="ws-src-kind"
            data-kind={t.id}
            disabled={t.off !== undefined}
            title={t.off ?? ""}
            onClick={() => t.id === "github" && props.onPick("github")}
          >
            <b>{t.title}</b>
            <span>{t.off !== undefined && t.id === "github" ? t.off : t.text}</span>
          </button>
        ))}
        <a class="ws-src-kind" data-kind="build" href="#/plugins">
          <b>Build a plugin for your tracker</b>
          <span>An agent writes it with you, then you add it as a source.</span>
        </a>
      </fieldset>
      <p class="ws-src-help ws-src-pickfoot">
        {props.onBack ? (
          <>
            <button type="button" class="ws-linkish" onClick={props.onBack}>
              ‹ Back
            </button>
            {" · "}
          </>
        ) : null}
        Already have a plugin? Add it from{" "}
        <button
          type="button"
          class="ws-linkish"
          id="ws-source-git"
          onClick={() => props.onPick("git")}
        >
          a git repository
        </button>{" "}
        or{" "}
        <button
          type="button"
          class="ws-linkish"
          id="ws-source-folder"
          onClick={() => props.onPick("folder")}
        >
          a folder
        </button>
        .
      </p>
    </div>
  );
}

/** Adding a source: the tracker first, then one form of its blocks; nothing is written until Add source. */
function AddSource(props: {
  project: string;
  busy: boolean;
  hasGithub: boolean;
  /** Open straight on this kind (the board's GitHub tile). */
  kind?: Kind;
  onCancel(): void;
  onAdd(input: AddPluginInput, autostart: SourceAutostart): Promise<string | undefined>;
}) {
  const api = useClient();
  const [kind, setKind] = useState<Kind | undefined>(props.kind);
  const [repo, setRepo] = useState<string | undefined>(undefined);
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    api.repositories(props.project).then(
      (r) => setRepo(githubRepoOf(r)),
      () => setRepo(undefined),
    );
    api.github().then(
      (g) => setSignedIn(g.connected),
      () => setSignedIn(undefined),
    );
  }, [props.project]);

  return (
    <article class="ws-src-card ws-src-add" id="ws-plugin-add">
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{kind === undefined ? "Connect a tracker" : "Add a task source"}</b>
          {kind === undefined ? (
            <span class="ws-src-origin">
              Its tasks come to the Backlog; kodel reads them and writes nothing unless you let it.
            </span>
          ) : null}
        </div>
      </div>
      {kind === undefined ? (
        <TrackerPicker
          repo={repo}
          signedIn={signedIn}
          hasGithub={props.hasGithub}
          onPick={setKind}
          onBack={props.onCancel}
        />
      ) : (
        <NewSourceForm
          project={props.project}
          kind={kind}
          repo={repo}
          busy={props.busy}
          onBack={() => setKind(undefined)}
          onCancel={props.onCancel}
          onAdd={props.onAdd}
        />
      )}
    </article>
  );
}

function NewSourceForm(props: {
  project: string;
  kind: Kind;
  repo: string | undefined;
  busy: boolean;
  onBack(): void;
  onCancel(): void;
  onAdd(input: AddPluginInput, autostart: SourceAutostart): Promise<string | undefined>;
}) {
  const { kind } = props;
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [path, setPath] = useState("");
  const [folder, setFolder] = useState("");
  const [create, setCreate] = useState<TaskSourcePolicy>(NEW_SOURCE_POLICY);
  const [transition, setTransition] = useState<TaskSourcePolicy>(NEW_SOURCE_POLICY);
  const [starts, setStarts] = useState<Starts>("off");
  const [labels, setLabels] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const target: SourceQueryTargetInput | undefined =
    kind === "github" ? { draft: { kind: "plugin:github", from: BUILTIN_GITHUB } } : undefined;
  const { fields, error: fieldsError, loading } = useSourceFields(props.project, target);
  const [form, setForm] = useState<SelectionForm>({ filters: [], order: [] });
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (fields !== undefined && !seeded) {
      setForm(defaultForm(fields));
      setSeeded(true);
    }
  }, [fields, seeded]);
  const problems = target === undefined ? {} : formProblems(form, fields);

  const whereWhy =
    kind === "git" && url.trim() === ""
      ? "Give the repository's address"
      : kind === "folder" && folder.trim() === ""
        ? "Give the folder"
        : undefined;
  const autostart: SourceAutostart | undefined =
    starts === "labels" ? autostartOf("labels", labels, "any", "") : starts;
  const why =
    whereWhy ??
    (autostart === undefined
      ? "Name at least one label"
      : Object.keys(problems).length > 0
        ? "A filter needs attention"
        : props.busy
          ? "Adding…"
          : undefined);
  const noun = kind === "github" ? "issues" : "tasks";

  return (
    <form
      class="ws-src-form ws-src-blocks"
      onSubmit={async (e) => {
        e.preventDefault();
        if (why !== undefined || autostart === undefined) return;
        setError(undefined);
        const source: Pick<AddPluginInput, "git" | "folder"> =
          kind === "github"
            ? { folder: BUILTIN_GITHUB }
            : kind === "git"
              ? {
                  git: {
                    url: url.trim(),
                    ...(ref.trim() ? { ref: ref.trim() } : {}),
                    ...(path.trim() ? { path: path.trim() } : {}),
                  },
                }
              : { folder: folder.trim() };
        const select = target === undefined ? {} : storedOf(form, fields);
        const input: AddPluginInput = {
          ...source,
          create,
          transition,
          ...(select.where !== undefined || select.order !== undefined ? { select } : {}),
        };
        setError(await props.onAdd(input, autostart));
      }}
    >
      <section class="ws-src-block" aria-labelledby="ws-source-source-h">
        <div class="ws-src-blockhead">
          <div>
            <h4 id="ws-source-source-h">Source</h4>
            <p class="ws-src-help">Where the tasks are read from.</p>
          </div>
        </div>
        {kind === "github" ? (
          <div class="ws-src-ctl" id="ws-source-github">
            <span>
              <b>GitHub</b> · {props.repo ?? "the project's GitHub repository"}
              {fields?.me ? ` · signed in as @${fields.me.name}` : ""}
            </span>
            <button type="button" class="ws-linkish" onClick={props.onBack}>
              Change
            </button>
            {fieldsError !== undefined && /sign|connect/i.test(fieldsError) ? (
              <a class="ws-btn" href="#/node/github">
                Connect GitHub
              </a>
            ) : null}
          </div>
        ) : kind === "git" ? (
          <>
            <Field
              label="Repository"
              help="The address you would clone, for example git@github.com:team/tracker-plugin.git"
            >
              <input
                class="ws-ap-input ws-src-input"
                id="ws-plugin-url"
                aria-label="Repository"
                value={url}
                {...PLAIN_TEXT}
                onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
              />
            </Field>
            <Field label="Branch, tag or commit (optional)" help="Its default branch when empty.">
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Branch, tag or commit"
                value={ref}
                {...PLAIN_TEXT}
                onInput={(e) => setRef((e.target as HTMLInputElement).value)}
              />
            </Field>
            <Field
              label="Folder in the repository (optional)"
              help="Where its kodel-plugin.json is, when it is not at the top."
            >
              <input
                class="ws-ap-input ws-src-input"
                aria-label="Folder in the repository"
                value={path}
                {...PLAIN_TEXT}
                onInput={(e) => setPath((e.target as HTMLInputElement).value)}
              />
            </Field>
          </>
        ) : (
          <Field label="Folder on the node" help="The folder that holds its kodel-plugin.json.">
            <input
              class="ws-ap-input ws-src-input"
              id="ws-plugin-folder"
              aria-label="Folder on the node"
              value={folder}
              {...PLAIN_TEXT}
              onInput={(e) => setFolder((e.target as HTMLInputElement).value)}
            />
          </Field>
        )}
      </section>

      {target !== undefined ? (
        <SelectionBlocks
          project={props.project}
          target={target}
          {...(fields === undefined ? {} : { fields })}
          {...(fieldsError === undefined ? {} : { fieldsError })}
          loading={loading}
          noun={noun}
          sourceName="the GitHub issues"
          form={form}
          problems={problems}
          onChange={setForm}
        />
      ) : (
        <section class="ws-src-block" aria-label="Filters">
          <div class="ws-src-blockhead">
            <div>
              <h4>Filters</h4>
              <p class="ws-src-help">
                Filters can be chosen once the plugin is on: nothing of it runs until you review
                what it may do and turn it on, on its card.
              </p>
            </div>
          </div>
        </section>
      )}

      <section class="ws-src-block" aria-labelledby="ws-source-rights-h">
        <div class="ws-src-blockhead">
          <div>
            <h4 id="ws-source-rights-h">Agent rights</h4>
            <p class="ws-src-help">What the agent may change in the tracker. You always may.</p>
          </div>
        </div>
        <Field label={AGENT_CREATES} help={AGENT_CREATES_HELP}>
          <Switch
            label={AGENT_CREATES}
            id="ws-plugin-create"
            checked={agentMay(create)}
            onChange={(on) => setCreate(agentPolicy(on))}
          />
        </Field>
        <Field label={AGENT_MOVES} help={AGENT_MOVES_HELP}>
          <Switch
            label={AGENT_MOVES}
            id="ws-plugin-transition"
            checked={agentMay(transition)}
            onChange={(on) => setTransition(agentPolicy(on))}
          />
        </Field>
        <Field label={AUTOSTART} help={AUTOSTART_HELP}>
          <Picker
            class="ws-src-pick"
            label={AUTOSTART}
            value={starts}
            options={STARTS}
            onChange={(v) => setStarts(v as Starts)}
          />
        </Field>
        {starts === "labels" ? (
          <Field label="Labels" help="A task with any of them starts, for example: kodel, ready.">
            <input
              class="ws-ap-input ws-src-input"
              aria-label="Labels"
              value={labels}
              {...PLAIN_TEXT}
              onInput={(e) => setLabels((e.target as HTMLInputElement).value)}
            />
          </Field>
        ) : null}
      </section>

      {error !== undefined ? <p class="ws-bad ws-src-error">{error}</p> : null}

      <div class="ws-src-foot">
        <div class="ws-src-acts">
          <button
            type="submit"
            class="ws-btn primary"
            id="ws-plugin-add-go"
            disabled={why !== undefined}
            title={why ?? ""}
          >
            {props.busy ? (kind === "git" ? "Fetching…" : "Adding…") : "Add source"}
          </button>
          {why !== undefined && !props.busy ? <span class="ws-src-why">{why}</span> : null}
        </div>
        <div class="ws-src-acts">
          <button type="button" class="ws-btn quiet" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </form>
  );
}
