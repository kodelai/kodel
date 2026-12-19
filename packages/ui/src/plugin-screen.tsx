/** @jsxImportSource preact */
/**
 * The screen of one plugin (plugin api 2, part 9; docs/plans/plugin_api_design.md, section 13): everything about the
 * plugin in one panel, opened beside the centre like a task or a run (docs/ui.md, "Panels"). From the top: its name,
 * state and the one action that fixes it; trust and update; what it can do and what it may do; its settings with its
 * secrets and sign-ins; where it is used; its version and trust; turning it off and removing it.
 *
 * A secret's value never comes to this page: the node says whether one is set, by whom and when. A value the person
 * types goes to the node once, in its own request, and the field is emptied at once; the settings form leaves secret
 * fields out.
 */
import type {
  ConnectorProbeView,
  NodeConnectorView,
  PluginAuthView,
  PluginDoctorEntryView,
  PluginOptionsSchema,
  PluginPermissionView,
  PluginSecretFieldView,
  PluginSignInView,
  PluginUpdateView,
  PluginView,
  ProjectConnectorView,
} from "@kodel-ai/node-client";
import { ApiError } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PENDING_SOURCE_KEY } from "./board-model";
import { pluginMayDo } from "./connectors-model";
import { useClient } from "./context";
import { InstalledProjects } from "./installed";
import { Picker } from "./picker";
import {
  allowedKeys,
  CONNECTORS_CHANGED_EVENT,
  canLines,
  canSignIn,
  dayWords,
  fieldLabel,
  finishTools,
  flowEnd,
  GITHUB_CONNECTOR,
  type MainAction,
  offKeys,
  panelPluginOf,
  pendingSource,
  permissionLines,
  permissionsEditable,
  plainOptions,
  plainSchema,
  pluginSource,
  pluginState,
  pluginTitle,
  prepareTools,
  scopeWords,
  secretWords,
  signInButton,
  signInWords,
  toolsState,
  turnOffTools,
  updateLabel,
  usedWords,
  verificationLink,
  type WhereAction,
  whereItWorks,
  whoWords,
} from "./plugin-screen-model";
import { BUILTIN_GITHUB, optionsFromInputs, optionText, summaryLines } from "./plugins-model";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";
import { Switch } from "./ui";
import { settingsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A plugin opens in the view panel, by where it was clicked. */
export const PLUGIN_WINDOW_EVENT = "kodel:plugin-window";
export interface PluginWindowDetail {
  project: string;
  plugin: string;
}
export function openPluginWindow(project: string, plugin: string) {
  window.dispatchEvent(
    new CustomEvent<PluginWindowDetail>(PLUGIN_WINDOW_EVENT, { detail: { project, plugin } }),
  );
}

/** A change made on the plugin's screen: the Task sources of its project read their sources again. */
export const PLUGIN_CHANGED_EVENT = "kodel:plugin-changed";
/** `panel`: sent by the plugin's own panel, which has read the plugin again already. */
const changed = (project: string, from?: "panel") =>
  window.dispatchEvent(
    new CustomEvent<{ project: string; from?: "panel" }>(PLUGIN_CHANGED_EVENT, {
      detail: { project, ...(from === undefined ? {} : { from }) },
    }),
  );

/** "Turn on" of the Tasks row: the Task sources of the project open the form that adds GitHub. */
export const ADD_SOURCE_EVENT = "kodel:add-source";
function addGithubSource(project: string) {
  try {
    sessionStorage.setItem(PENDING_SOURCE_KEY, JSON.stringify(pendingSource(project, "github")));
  } catch {
    // The Task sources then open on their list, without the form.
  }
  window.dispatchEvent(
    new CustomEvent<{ project: string; kind: "github" }>(ADD_SOURCE_EVENT, {
      detail: { project, kind: "github" },
    }),
  );
  location.hash = settingsHash(project, "sources");
}

/** How often a sign-in under way is read again while the person enters the code. */
const FLOW_POLL_MS = 3000;

export function PluginPanel(props: { project: string; plugin: string }) {
  const api = useClient();
  const { project, plugin } = props;
  const [p, setP] = useState<PluginView | undefined>(undefined);
  const [source, setSource] = useState<string | undefined>(undefined);
  const [doctor, setDoctor] = useState<PluginDoctorEntryView | undefined>(undefined);
  const [auth, setAuth] = useState<PluginAuthView | undefined>(undefined);
  const [authError, setAuthError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(false);
  const [done, setDone] = useState<string | undefined>(undefined);
  // Whether the node keeps the plugin's one record (TASK-Y5R7): its Projects section then says where it works.
  const [installed, setInstalled] = useState(false);
  useEffect(() => {
    setInstalled(false);
    api.installedPlugin(plugin).then(
      () => setInstalled(true),
      () => setInstalled(false),
    );
  }, [plugin]);

  const readAuth = (view: PluginView) => {
    // The node keeps secrets and sign-ins for a plugin of api 2 it trusts; there is nothing to read before.
    if ((view.api ?? 1) < 2 || view.state !== "trusted") {
      setAuth(undefined);
      setAuthError(undefined);
      return Promise.resolve();
    }
    return api.pluginAuth(project, view.id).then(
      (a) => {
        setAuth(a);
        setAuthError(undefined);
      },
      // A node without the secrets and sign-ins of plugins (before plugin api 2, part 2) has nothing to show here.
      (e) => setAuthError(e instanceof ApiError && e.status === 404 ? undefined : messageOf(e)),
    );
  };
  const load = async () => {
    try {
      const [view, report] = await Promise.all([
        api.plugins(project),
        api.pluginDoctor(project).catch(() => undefined),
      ]);
      // The connectors' "Plugin" opens the bundled GitHub by its connector's name, whatever its source is called.
      const found = panelPluginOf(view.plugins, plugin);
      setGone(found === undefined);
      setP(found);
      setSource(found?.source);
      setDoctor(found === undefined ? undefined : report?.plugins.find((x) => x.id === found.id));
      setError(undefined);
      if (found !== undefined) await readAuth(found);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  useEffect(() => {
    setP(undefined);
    setAuth(undefined);
    setReview(false);
    setDone(undefined);
    void load();
  }, [project, plugin]);

  // A source added or removed in Task sources changes what this panel says (GitHub's "Where it works").
  useEffect(() => {
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<{ project: string; from?: "panel" }>).detail;
      if (d?.project === project && d.from !== "panel") void load();
    };
    window.addEventListener(PLUGIN_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PLUGIN_CHANGED_EVENT, onChanged);
  }, [project, plugin]);

  // While a sign-in waits for its code, read it again until it ends.
  const waiting = auth?.sign_ins.some((s) => s.flow?.state === "waiting") === true;
  useEffect(() => {
    if (!waiting || p === undefined) return;
    const t = setInterval(() => void readAuth(p), FLOW_POLL_MS);
    return () => clearInterval(t);
  }, [waiting, p?.id, p?.state]);
  // When it ends, the plugin's state and its Task sources card change: read them again.
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) {
      void load();
      changed(project, "panel");
    }
    wasWaiting.current = waiting;
  }, [waiting]);

  /** Runs a change, reads the plugin again and tells the Task sources; the error, if any. */
  const act = async (work: () => Promise<unknown>, after?: string): Promise<string | undefined> => {
    setBusy(true);
    setDone(undefined);
    try {
      await work();
      await load();
      changed(project, "panel");
      if (after !== undefined) setDone(after);
      return undefined;
    } catch (e) {
      return messageOf(e);
    } finally {
      setBusy(false);
    }
  };

  if (error !== undefined && p === undefined)
    return (
      <div class="pp-body" data-plugin={plugin}>
        <p class="ws-bad">{error}</p>
      </div>
    );
  // A plugin with one record that is no task source here (its tools only, say): its parts are turned on below.
  if (gone && installed)
    return (
      <div class="pp-body" id="pp-plugin" data-plugin={plugin} data-state="wait">
        <header class="pp-hd">
          <div class="pp-nm">
            <h2>{plugin === GITHUB_CONNECTOR ? "GitHub" : plugin}</h2>
            <div class="pp-meta">
              <span class="pp-src">Installed on this node</span>
            </div>
          </div>
        </header>
        <InstalledProjects plugin={plugin} focus={project} />
      </div>
    );
  if (gone && plugin === GITHUB_CONNECTOR)
    return (
      <div class="pp-body" id="pp-plugin" data-plugin={plugin} data-state="wait">
        <header class="pp-hd">
          <div class="pp-nm">
            <h2>GitHub</h2>
            <div class="pp-meta">
              <span class="pp-src">Built into Kodel</span>
            </div>
          </div>
        </header>
        <WhereItWorks
          project={project}
          source={undefined}
          onChanged={() => changed(project, "panel")}
        />
      </div>
    );
  if (gone)
    return (
      <div class="pp-body" data-plugin={plugin}>
        <p class="ws-faint" id="pp-gone">
          {plugin} is not a plugin of {project} any more.
        </p>
      </div>
    );
  if (p === undefined)
    return (
      <div class="pp-body" data-plugin={plugin}>
        <p class="ws-faint">Reading the plugin…</p>
      </div>
    );

  const state = pluginState(p, auth, doctor);
  const builtin = p.from === BUILTIN_GITHUB;
  const onMain = (a: MainAction) => {
    if (a.kind === "trust") setReview(true);
    else if (a.kind === "token") focusById(`pp-secret-${a.field}`);
    else if (a.kind === "sign_in") focusById(`pp-signin-${a.name}`);
    else focusById("pp-update");
  };

  return (
    <div class="pp-body" id="pp-plugin" data-plugin={p.id} data-state={state.tone}>
      <header class="pp-hd">
        <div class="pp-nm">
          <h2>{pluginTitle(p)}</h2>
          <div class="pp-meta">
            <span class={`pp-badge is-${state.tone}`} data-badge={state.tone}>
              <span class="pp-dot" />
              {state.word}
            </span>
            {p.summary?.version ? <span>{p.summary.version}</span> : null}
            <span class="pp-src">{pluginSource(p)}</span>
          </div>
        </div>
        {state.action ? (
          <button
            type="button"
            class="ws-btn primary pp-btnlg"
            id="pp-main"
            disabled={busy}
            onClick={() => onMain(state.action as MainAction)}
          >
            {state.action.label}
          </button>
        ) : null}
      </header>

      {state.note ? (
        <Note tone={state.tone === "bad" ? "bad" : "wait"} id="pp-note">
          {state.note}
        </Note>
      ) : null}
      {done !== undefined ? (
        <Note tone="ok" id="pp-done">
          {done}
        </Note>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}

      {review && state.action?.kind === "trust" && p.summary ? (
        <TrustBlock
          p={p}
          busy={busy}
          onTrust={() =>
            act(
              () =>
                api.trustPlugin(
                  project,
                  p.id,
                  p.summary?.hashes as NonNullable<PluginView["summary"]>["hashes"],
                ),
              "Trusted: it runs now.",
            ).then((e) => {
              if (e === undefined) setReview(false);
              return e;
            })
          }
        />
      ) : null}

      {p.update ? (
        <UpdateBlock
          p={p}
          update={p.update}
          busy={busy}
          onUpdate={(allow) =>
            act(
              () =>
                api.updatePluginTo(project, p.id, {
                  version: p.update?.version ?? "",
                  ...(p.update?.commit === undefined ? {} : { commit: p.update.commit }),
                  allow,
                }),
              `Updated to ${p.update?.version}.`,
            )
          }
        />
      ) : null}

      <Section title="What it can do" id="pp-can">
        {canLines(p).length === 0 ? (
          <Line>Kodel has not read what it provides yet.</Line>
        ) : (
          canLines(p).map((l) => <Line key={l}>{l}</Line>)
        )}
      </Section>

      <Permissions
        p={p}
        busy={busy}
        onSet={(off) => act(() => api.setPluginPermissions(project, p.id, off))}
      />

      <Settings
        project={project}
        p={p}
        auth={auth}
        authError={authError}
        busy={busy}
        onSaveOptions={(options) =>
          act(() => api.setPluginOptions(project, p.id, options), "Settings saved.")
        }
        onSetSecret={(field, value) =>
          act(
            () => api.setPluginSecret(project, p.id, field, value),
            "Saved. Kodel keeps it and never shows it again.",
          )
        }
        onRemoveSecret={(field) => act(() => api.removePluginSecret(project, p.id, field))}
      />

      <SignIns
        p={p}
        auth={auth}
        busy={busy}
        onStart={(name) => act(() => api.startPluginSignIn(project, p.id, name))}
        onSignOut={(name) => act(() => api.signOutOfPlugin(project, p.id, name), "Signed out.")}
        onClient={(name, client) =>
          act(() => api.setPluginSignInClient(project, p.id, name, client))
        }
      />

      {installed ? (
        <InstalledProjects plugin={p.id} focus={project} />
      ) : builtin ? (
        <WhereItWorks
          project={project}
          source={source ?? p.source}
          onChanged={() => changed(project, "panel")}
        />
      ) : (
        <Section title="Where it is used" id="pp-used">
          <Line right={<a href={settingsHash(project, "sources")}>Open Task sources</a>}>
            {usedWords(project, source ?? p.source)}
          </Line>
        </Section>
      )}

      <Versions
        p={p}
        busy={busy}
        onCheck={() =>
          act(() => api.updatePlugin(project, p.id), "Fetched the latest: review it to turn it on.")
        }
      />

      {doctor !== undefined && doctor.problems.length > 0 ? (
        <Section title="What Kodel checked" id="pp-doctor">
          {doctor.problems.map((x) => (
            <Line key={`${x.kind}:${x.message}`} tone="red">
              {x.message}
            </Line>
          ))}
        </Section>
      ) : null}

      <Danger
        p={p}
        project={project}
        builtin={builtin}
        busy={busy}
        onTurnOff={() =>
          act(() => api.untrustPlugin(project, p.id), "Turned off: its code no longer runs.")
        }
        onRemove={() => act(() => api.removePlugin(project, p.id))}
      />
    </div>
  );
}

/** JSON with the keys of the top object in order, so the same options compare equal whatever their order. */
const sortedJson = (o: Record<string, unknown>): string =>
  JSON.stringify(
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k]]),
  );

function focusById(id: string) {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: "center" });
  if (el instanceof HTMLInputElement || el instanceof HTMLButtonElement) el.focus();
  else el?.querySelector<HTMLElement>("input, button")?.focus();
}

function Note(props: { tone: "ok" | "wait" | "bad"; id?: string; children: ComponentChildren }) {
  return (
    <div
      class={`pp-note is-${props.tone}`}
      id={props.id}
      role={props.tone === "ok" ? "status" : undefined}
    >
      <span class="t">{props.children}</span>
    </div>
  );
}

function Section(props: {
  title: string;
  id?: string;
  lead?: string;
  children: ComponentChildren;
}) {
  return (
    <section class="pp-sec" id={props.id}>
      <h3>{props.title}</h3>
      {props.lead ? <p class="pp-lead">{props.lead}</p> : null}
      {props.children}
    </section>
  );
}

function Line(props: { tone?: "red"; right?: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class={`pp-line${props.tone === "red" ? " red" : ""}`}>
      <i />
      <span class="pp-lt">{props.children}</span>
      {props.right ? <span class="r">{props.right}</span> : null}
    </div>
  );
}

// ── trust and update ─────────────────────────────────────────────────────────────

function TrustBlock(props: {
  p: PluginView;
  busy: boolean;
  onTrust(): Promise<string | undefined>;
}) {
  const [error, setError] = useState<string | undefined>(undefined);
  const s = props.p.summary;
  if (s === undefined) return null;
  return (
    <section class="pp-box" id="pp-trust" aria-label="Review and trust">
      <h3>
        Trust {pluginTitle(props.p)} {s.version}?
      </h3>
      <dl class="pp-dl">
        {summaryLines(s).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p class="pp-lead">
        Trusting lets its code run on the node with what is listed above. It may send what it
        receives to the hosts it talks to. You can turn it off at any time.
      </p>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        <button
          type="button"
          class="ws-btn primary pp-btnlg"
          id="pp-trust-go"
          disabled={props.busy}
          onClick={async () => setError(await props.onTrust())}
        >
          Trust and turn on
        </button>
      </div>
    </section>
  );
}

function UpdateBlock(props: {
  p: PluginView;
  update: PluginUpdateView;
  busy: boolean;
  onUpdate(allow: string[]): Promise<string | undefined>;
}) {
  const u = props.update;
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => setAllowed(new Set()), [u.version, u.commit]);
  const from = props.p.summary?.version;
  if (u.retagged === true)
    return (
      <Note tone="bad" id="pp-update">
        The tag of {u.version} now names another commit
        {u.commit ? ` (${u.commit.slice(0, 7)})` : ""}. Kodel does not update to it: ask the
        plugin's author why the tag moved.
      </Note>
    );
  const taken = allowedKeys(u, allowed);
  return (
    <section class="pp-box upd" id="pp-update" aria-label="Update">
      <h3>
        Update {from === undefined ? "" : `${from} → `}
        {u.version}
      </h3>
      {u.changes.map((c) => (
        <Line key={c}>{c}</Line>
      ))}
      {u.grown.map((g) => (
        <div class={`pp-grown${g.risk === "high" ? " red" : ""}`} key={g.key} data-grown={g.key}>
          <span class="pp-lt">
            <b>New permission:</b> {g.text}
            {g.need ? <span class="pp-need">Needed by {g.need}</span> : null}
          </span>
          <label class="pp-check">
            <input
              type="checkbox"
              checked={allowed.has(g.key)}
              onChange={(e) => {
                const next = new Set(allowed);
                if ((e.target as HTMLInputElement).checked) next.add(g.key);
                else next.delete(g.key);
                setAllowed(next);
              }}
            />{" "}
            Allow
          </label>
        </div>
      ))}
      {u.changelog ? (
        <div class="pp-cl">
          <b>What's new in {u.version}</b>
          <p>{u.changelog}</p>
        </div>
      ) : null}
      <p class="pp-lead">
        {u.grown.length === 0
          ? `Updating is your trust in ${u.version}. What you turned off stays off.`
          : taken.length === u.grown.length
            ? `Updating is your trust in ${u.version}, with what you allowed. What you turned off stays off.`
            : `It updates without what is not ticked, and works as if it had not asked for it. What you turned off stays off.`}
      </p>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        <button
          type="button"
          class="ws-btn primary pp-btnlg"
          id="pp-update-go"
          disabled={props.busy}
          onClick={async () => setError(await props.onUpdate(taken))}
        >
          {updateLabel(u, allowed)}
        </button>
        {u.commit ? <span class="pp-sub">commit {u.commit.slice(0, 7)}</span> : null}
      </div>
    </section>
  );
}

// ── what it may do ───────────────────────────────────────────────────────────────

function Permissions(props: {
  p: PluginView;
  busy: boolean;
  onSet(off: string[]): Promise<string | undefined>;
}) {
  const [error, setError] = useState<string | undefined>(undefined);
  const lines = permissionLines(props.p);
  const editable = permissionsEditable(props.p) && props.p.state === "trusted";
  return (
    <Section title="What it may do" id="pp-perms">
      {lines.length === 0 ? (
        <Line>No network, no tokens, no commands.</Line>
      ) : (
        lines.map((l: PluginPermissionView) => (
          <div
            key={l.key}
            class={`pp-line${l.risk === "high" ? " red" : ""}${l.off === true ? " off" : ""}`}
            data-perm={l.key}
          >
            <i />
            <span class="pp-lt">{l.text}</span>
            {l.off === true ? <span class="pp-sub">turned off by you</span> : null}
            {editable ? (
              <span class="r">
                <button
                  type="button"
                  class="pp-link"
                  disabled={props.busy}
                  onClick={async () =>
                    setError(await props.onSet(offKeys(lines, l.key, l.off === true)))
                  }
                >
                  {l.off === true ? "Turn on" : "Turn off"}
                </button>
              </span>
            ) : null}
          </div>
        ))
      )}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </Section>
  );
}

// ── settings, secrets and sign-ins ───────────────────────────────────────────────

function Settings(props: {
  project: string;
  p: PluginView;
  auth: PluginAuthView | undefined;
  authError: string | undefined;
  busy: boolean;
  onSaveOptions(options: Record<string, unknown>): Promise<string | undefined>;
  onSetSecret(field: string, value: string): Promise<string | undefined>;
  onRemoveSecret(field: string): Promise<string | undefined>;
}) {
  const { p } = props;
  const schema = plainSchema(p.options_schema);
  const envSecrets = Object.entries(p.secrets ?? {});
  const secretFields = props.auth?.secrets ?? [];
  const api2Untrusted = (p.api ?? 1) >= 2 && p.state !== "trusted";
  if (
    schema === undefined &&
    envSecrets.length === 0 &&
    secretFields.length === 0 &&
    !api2Untrusted
  )
    return null;
  return (
    <Section title="Settings" id="pp-settings">
      {schema ? (
        <OptionsForm
          schema={schema}
          full={p.options_schema}
          options={p.options ?? {}}
          busy={props.busy}
          warnTrust={(p.api ?? 1) < 2 && p.from !== BUILTIN_GITHUB}
          onSave={props.onSaveOptions}
        />
      ) : null}
      {secretFields.map((s) => (
        <SecretField
          key={s.field}
          project={props.project}
          secret={s}
          busy={props.busy}
          onSet={(v) => props.onSetSecret(s.field, v)}
          onRemove={() => props.onRemoveSecret(s.field)}
        />
      ))}
      {props.authError !== undefined ? <p class="ws-bad">{props.authError}</p> : null}
      {api2Untrusted ? (
        <p class="pp-lead">Its tokens and sign-ins can be set once you trust it.</p>
      ) : null}
      {envSecrets.length > 0 ? (
        <div class="pp-field" id="pp-env-secrets">
          <span class="pp-flabel">
            Secrets it reads
            <InfoTip tip="Variables the plugin reads from the project's secrets." />
          </span>
          {envSecrets.map(([name, set]) => (
            <div class="pp-line" key={name} data-secret={name} data-set={set}>
              <i />
              <span class="pp-lt">
                <code>{name}</code>{" "}
                <span class={set ? "pp-sub" : "ws-bad"}>{set ? "set" : "not set"}</span>
              </span>
            </div>
          ))}
          <a class="ws-btn" href={settingsHash(props.project, "secrets")}>
            Open the project's secrets
          </a>
        </div>
      ) : null}
    </Section>
  );
}

function OptionsForm(props: {
  schema: PluginOptionsSchema;
  full: PluginOptionsSchema | undefined;
  options: Record<string, unknown>;
  busy: boolean;
  warnTrust: boolean;
  onSave(options: Record<string, unknown>): Promise<string | undefined>;
}) {
  const saved = plainOptions(props.options, props.full);
  const textsOf = () =>
    Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, optionText(v)]));
  const flagsOf = () =>
    Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === "boolean")) as Record<
      string,
      boolean
    >;
  const [texts, setTexts] = useState<Record<string, string>>(textsOf);
  const [flags, setFlags] = useState<Record<string, boolean>>(flagsOf);
  const [error, setError] = useState<string | undefined>(undefined);
  const key = JSON.stringify(saved);
  useEffect(() => {
    setTexts(textsOf());
    setFlags(flagsOf());
    setError(undefined);
  }, [key]);
  const known = new Set(Object.keys(props.schema.properties));
  const formed = optionsFromInputs(props.schema, texts, flags);
  // What the form does not show (an option the schema no longer names) is kept as it is.
  const next = {
    ...Object.fromEntries(Object.entries(saved).filter(([k]) => !known.has(k))),
    ...formed,
  };
  const dirty = sortedJson(next) !== sortedJson(saved);
  const why = !dirty ? "Nothing changed" : props.busy ? "Saving…" : undefined;
  return (
    <form
      class="pp-form"
      id="pp-options"
      onSubmit={async (e) => {
        e.preventDefault();
        if (why !== undefined) return;
        setError(await props.onSave(next));
      }}
    >
      {Object.entries(props.schema.properties).map(([name, prop]) => {
        const required = props.schema.required?.includes(name) ?? false;
        const label = `${fieldLabel(name, prop)}${required ? "" : " (optional)"}`;
        const id = `pp-opt-${name}`;
        return (
          <div class="pp-field" key={name} data-option={name}>
            <label class="pp-flabel" for={prop.enum && prop.type !== "boolean" ? undefined : id}>
              {label}
              {prop.description ? <InfoTip tip={prop.description} /> : null}
            </label>
            {prop.type === "boolean" ? (
              <Switch
                id={id}
                label={label}
                checked={flags[name] ?? (prop.default as boolean | undefined) ?? false}
                onChange={(on) => setFlags({ ...flags, [name]: on })}
              />
            ) : prop.enum ? (
              <Picker
                class="pp-pick"
                label={label}
                value={texts[name] ?? ""}
                options={[
                  {
                    value: "",
                    label:
                      prop.default !== undefined
                        ? `Default (${optionText(prop.default)})`
                        : "Not set",
                  },
                  ...prop.enum.map((v) => ({ value: String(v), label: String(v) })),
                ]}
                onChange={(v) => setTexts({ ...texts, [name]: v })}
              />
            ) : (
              <input
                id={id}
                class="ws-ap-input"
                placeholder={prop.default !== undefined ? optionText(prop.default) : ""}
                value={texts[name] ?? ""}
                {...PLAIN_TEXT}
                onInput={(e) =>
                  setTexts({ ...texts, [name]: (e.target as HTMLInputElement).value })
                }
              />
            )}
          </div>
        );
      })}
      {dirty && props.warnTrust ? (
        <p class="pp-lead">Saving new settings turns the plugin off until you review it again.</p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        <button type="submit" class="ws-btn primary" disabled={why !== undefined} title={why ?? ""}>
          Save
        </button>
        {dirty ? (
          <button
            type="button"
            class="ws-btn"
            onClick={() => {
              setTexts(textsOf());
              setFlags(flagsOf());
            }}
          >
            Undo changes
          </button>
        ) : null}
      </div>
    </form>
  );
}

/**
 * A secret field: whether it is set, by whom and when, and a password input to set or replace it. The value typed is
 * sent once and the input emptied; nothing on the page holds it afterwards.
 */
function SecretField(props: {
  project: string;
  secret: PluginSecretFieldView;
  busy: boolean;
  onSet(value: string): Promise<string | undefined>;
  onRemove(): Promise<string | undefined>;
}) {
  const s = props.secret;
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const id = `pp-secret-${s.field}`;
  const label = s.title ?? fieldLabel(s.field, undefined);
  const save = async () => {
    const el = input.current;
    const value = el?.value ?? "";
    if (el) el.value = "";
    setFilled(false);
    if (value === "") return;
    setError(await props.onSet(value));
  };
  return (
    <div class="pp-field" data-secret-field={s.field} data-set={s.set}>
      <label class="pp-flabel" for={id}>
        {label}
        {s.description ? <InfoTip tip={s.description} /> : null}
      </label>
      <div class="pp-in">
        <input
          id={id}
          ref={input}
          class="ws-ap-input"
          type="password"
          autoComplete="new-password"
          spellcheck={false}
          placeholder={s.set ? "•••••••• set: paste a new one to replace it" : "Paste it here"}
          onInput={(e) => setFilled((e.target as HTMLInputElement).value !== "")}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (!props.busy) void save();
            }
          }}
        />
        <button
          type="button"
          class={`ws-btn${s.set ? "" : " primary"}`}
          disabled={!filled || props.busy}
          title={filled ? "" : "Paste a value first"}
          onClick={() => void save()}
        >
          {s.set ? "Replace" : "Save"}
        </button>
      </div>
      <span class={`pp-sub${!s.set && s.required ? " pp-warn" : ""}`}>
        {secretWords(s, Date.now())} · {scopeWords(s.scope, props.project)}
        {s.set ? (
          <>
            {" · "}
            <button
              type="button"
              class="pp-link"
              disabled={props.busy}
              onClick={async () => {
                if (
                  globalThis.confirm?.(
                    `Remove ${label}? ${s.required ? "The plugin stops until you set it again." : ""}`,
                  ) ??
                  true
                )
                  setError(await props.onRemove());
              }}
            >
              Remove
            </button>
          </>
        ) : null}
      </span>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </div>
  );
}

function SignIns(props: {
  p: PluginView;
  auth: PluginAuthView | undefined;
  busy: boolean;
  onStart(name: string): Promise<string | undefined>;
  onSignOut(name: string): Promise<string | undefined>;
  onClient(
    name: string,
    client: { client_id?: string | null; client_secret?: string | null },
  ): Promise<string | undefined>;
}) {
  const list = props.auth?.sign_ins ?? [];
  if (list.length === 0) return null;
  return (
    <Section
      title="Sign-ins"
      id="pp-signins"
      lead="Kodel signs in for the plugin, keeps the token and renews it."
    >
      {list.map((s) => (
        <SignIn
          key={s.name}
          s={s}
          plugin={props.p.id}
          busy={props.busy}
          onStart={() => props.onStart(s.name)}
          onSignOut={() => props.onSignOut(s.name)}
          onClient={(c) => props.onClient(s.name, c)}
        />
      ))}
    </Section>
  );
}

function SignIn(props: {
  s: PluginSignInView;
  plugin: string;
  busy: boolean;
  onStart(): Promise<string | undefined>;
  onSignOut(): Promise<string | undefined>;
  onClient(client: {
    client_id?: string | null;
    client_secret?: string | null;
  }): Promise<string | undefined>;
}) {
  const { s } = props;
  const [error, setError] = useState<string | undefined>(undefined);
  const [more, setMore] = useState(false);
  const flow = s.flow?.state === "waiting" ? s.flow : undefined;
  const link = verificationLink(s);
  const ended = flowEnd(s);
  const title = s.title ?? s.name;
  return (
    <div
      class="pp-signin"
      id={`pp-signin-${s.name}`}
      data-sign-in={s.name}
      data-signed-in={s.signed_in}
    >
      <div class="pp-signin-top">
        <b>{title}</b>
        <span class={`pp-badge is-${s.signed_in ? "ok" : s.required ? "wait" : "off"}`}>
          <span class="pp-dot" />
          {s.signed_in ? "Signed in" : "Not signed in"}
        </span>
      </div>
      <p class="pp-sub">{signInWords(s, Date.now())}</p>
      {s.provider === "github" ? (
        <p class="pp-lead">
          Requests to GitHub go out as the node's GitHub sign-in; the plugin never gets its token.{" "}
          <a class="pp-a" href="#/node/github">
            The node's GitHub sign-in
          </a>
        </p>
      ) : null}
      {flow ? (
        <div class="pp-flow" id={`pp-flow-${s.name}`}>
          <span>Enter this code at {link === undefined ? flow.host : new URL(link).hostname}:</span>
          <code class="pp-code">{flow.user_code}</code>
          {link ? (
            <a class="ws-btn primary" href={link} target="_blank" rel="noopener noreferrer">
              Open {new URL(link).hostname}
            </a>
          ) : null}
          <span class="pp-sub">
            Waiting for you to enter it… The code expires at{" "}
            {new Date(flow.expires_at).toLocaleTimeString()}.
          </span>
        </div>
      ) : null}
      {ended !== undefined ? <p class="ws-bad">{ended}</p> : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        {canSignIn(s) && flow === undefined ? (
          <button
            type="button"
            class={`ws-btn${s.signed_in ? "" : " primary"}`}
            disabled={props.busy}
            onClick={async () => setError(await props.onStart())}
          >
            {s.signed_in ? "Sign in again" : signInButton(s, props.plugin)}
          </button>
        ) : null}
        {s.signed_in && s.provider !== "github" ? (
          <button
            type="button"
            class="ws-btn quiet"
            disabled={props.busy}
            onClick={async () => setError(await props.onSignOut())}
          >
            Sign out
          </button>
        ) : null}
      </div>
      {s.provider === "oauth2" ? (
        <div class="pp-more">
          <button
            type="button"
            class="ws-src-disclose"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            <span class={`ws-src-caret ${more ? "open" : ""}`} aria-hidden="true" />
            Your own OAuth app
          </button>
          {more ? <ClientForm s={s} busy={props.busy} onSave={props.onClient} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The company's own OAuth app for a sign-in: a client id, and a secret that is never shown back. */
function ClientForm(props: {
  s: PluginSignInView;
  busy: boolean;
  onSave(client: {
    client_id?: string | null;
    client_secret?: string | null;
  }): Promise<string | undefined>;
}) {
  const { s } = props;
  const own = s.client_overridden ? (s.client_id ?? "") : "";
  const [id, setId] = useState(own);
  const secret = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => setId(own), [own]);
  const dirty = id.trim() !== own || filled;
  return (
    <div class="pp-client">
      {s.client_stale ? (
        <p class="pp-lead pp-warn">
          Your app was set for other sign-in addresses than the plugin names now, so it is not used.
        </p>
      ) : null}
      <div class="pp-field">
        <label class="pp-flabel" for={`pp-client-${s.name}`}>
          Client id
          <InfoTip
            tip={`Empty: the plugin's own${s.client_id && !s.client_overridden ? ` (${s.client_id})` : ""}.`}
          />
        </label>
        <input
          id={`pp-client-${s.name}`}
          class="ws-ap-input"
          value={id}
          placeholder={s.client_overridden ? "" : (s.client_id ?? "")}
          {...PLAIN_TEXT}
          onInput={(e) => setId((e.target as HTMLInputElement).value)}
        />
      </div>
      <div class="pp-field">
        <label class="pp-flabel" for={`pp-client-secret-${s.name}`}>
          Client secret (optional)
        </label>
        <input
          id={`pp-client-secret-${s.name}`}
          ref={secret}
          class="ws-ap-input"
          type="password"
          autoComplete="new-password"
          placeholder={s.client_secret_set ? "•••••••• set: paste a new one to replace it" : ""}
          onInput={(e) => setFilled((e.target as HTMLInputElement).value !== "")}
        />
      </div>
      <p class="pp-lead">Changing the client id ends the sign-in made with the other one.</p>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="pp-actrow">
        <button
          type="button"
          class="ws-btn"
          disabled={!dirty || props.busy}
          title={dirty ? "" : "Nothing changed"}
          onClick={async () => {
            const value = secret.current?.value ?? "";
            if (secret.current) secret.current.value = "";
            setFilled(false);
            const client: { client_id?: string | null; client_secret?: string | null } = {};
            if (id.trim() !== own) client.client_id = id.trim() === "" ? null : id.trim();
            if (value !== "") client.client_secret = value;
            setError(await props.onSave(client));
          }}
        >
          Save
        </button>
        {s.client_secret_set ? (
          <button
            type="button"
            class="ws-btn quiet"
            disabled={props.busy}
            onClick={async () => setError(await props.onSave({ client_secret: null }))}
          >
            Remove the secret
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ── version, trust, removal ──────────────────────────────────────────────────────

function Versions(props: { p: PluginView; busy: boolean; onCheck(): Promise<string | undefined> }) {
  const { p } = props;
  const [error, setError] = useState<string | undefined>(undefined);
  const r = p.record;
  const who =
    r?.via.kind === "device"
      ? "from a paired device"
      : r?.via.kind === "terminal"
        ? "in a terminal"
        : whoWords(r?.via.kind);
  return (
    <Section title="Version and trust" id="pp-versions">
      <div class="pp-kv">
        <span>Version</span>
        <span>{p.summary?.version ?? "-"}</span>
        <span>Source</span>
        <span title={p.from}>{pluginSource(p)}</span>
        <span>Id</span>
        <span class="pp-code">{p.id}</span>
        {r ? (
          <>
            <span>Trusted</span>
            <span>
              {r.version} on {dayWords(Date.parse(r.trusted_at), Date.now())}
              {who ? ` ${who}` : ""}
            </span>
          </>
        ) : null}
        {p.summary ? (
          <>
            <span>Code</span>
            <span class="pp-code">sha256 {p.summary.hashes.tree.slice(0, 12)}…</span>
          </>
        ) : null}
      </div>
      {p.from.startsWith("git:") && p.update === undefined ? (
        <div class="pp-actrow">
          <button
            type="button"
            class="ws-btn"
            disabled={props.busy}
            onClick={async () => setError(await props.onCheck())}
          >
            Fetch the latest
          </button>
          <span class="pp-sub">A new version stays off until you review it.</span>
        </div>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </Section>
  );
}

function Danger(props: {
  p: PluginView;
  project: string;
  builtin: boolean;
  busy: boolean;
  onTurnOff(): Promise<string | undefined>;
  onRemove(): Promise<string | undefined>;
}) {
  const [error, setError] = useState<string | undefined>(undefined);
  const name = pluginTitle(props.p);
  return (
    <section class="pp-sec" id="pp-danger">
      <div class="pp-actrow">
        {props.p.state === "trusted" && !props.builtin ? (
          <button
            type="button"
            class="ws-btn quiet"
            disabled={props.busy}
            onClick={async () => {
              if (
                globalThis.confirm?.(
                  `Turn ${name} off? Its code stops at once: runs that use it pause, and Kodel stops renewing its sign-ins. Trust it again to turn it on.`,
                ) ??
                true
              )
                setError(await props.onTurnOff());
            }}
          >
            Turn off
          </button>
        ) : null}
        <button
          type="button"
          class="ws-btn quiet"
          disabled={props.busy}
          onClick={async () => {
            if (
              globalThis.confirm?.(
                `Remove ${name} from ${props.project}? Its tasks stay in the tracker; the project stops reading them.`,
              ) ??
              true
            )
              setError(await props.onRemove());
          }}
        >
          Remove from {props.project}
        </button>
      </div>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </section>
  );
}

// ── where it works (F38) ─────────────────────────────────────────────────────────

/**
 * The bundled GitHub's two places in the project: its issues as a task source, and its tools and steps as a
 * connector of the node granted to the project. Each is turned on here; approving the connector shows first what
 * its code may do, as Node → Connectors does.
 */
function WhereItWorks(props: { project: string; source: string | undefined; onChanged(): void }) {
  const api = useClient();
  const { project } = props;
  const [node, setNode] = useState<NodeConnectorView[] | undefined>(undefined);
  const [granted, setGranted] = useState<ProjectConnectorView[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ id: string; probe: ConnectorProbeView } | undefined>(
    undefined,
  );
  const load = async () => {
    const [list, of] = await Promise.all([api.connectors(), api.projectConnectors(project)]);
    setNode(list);
    setGranted(of);
  };
  useEffect(() => {
    setNode(undefined);
    setReview(undefined);
    load().catch((e) => setError(messageOf(e)));
  }, [project]);
  // A grant, a revoke or an approval made in the Connectors screens.
  useEffect(() => {
    const onChanged = () => void load().catch(() => undefined);
    window.addEventListener(CONNECTORS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CONNECTORS_CHANGED_EVENT, onChanged);
  }, [project]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await load();
      props.onChanged();
    } catch (e) {
      setError(messageOf(e));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const tools = node === undefined ? undefined : toolsState(node, granted);
  const rows = whereItWorks(props.source, tools ?? { kind: "none" });
  const onAction = (a: WhereAction) => {
    if (a.kind === "add_source") addGithubSource(project);
    else if (a.kind === "tools_off" && tools !== undefined && tools.kind === "granted") {
      const id = tools.id;
      void run(() => turnOffTools(api, project, id).then(() => undefined));
    } else if (a.kind === "tools_on" && tools !== undefined) {
      void run(async () => {
        const ready = await prepareTools(api, project, tools);
        // Approving waits for the person to read what its code may do; a granted-only step goes on at once.
        if (ready.probe !== undefined) setReview({ id: ready.id, probe: ready.probe });
        else await finishTools(api, project, ready.id, undefined);
      });
    }
  };
  return (
    <Section title="Where it works" id="pp-where">
      {rows.map((r) => (
        <div class={`pp-line pp-where is-${r.tone}`} key={r.key} data-where={r.key}>
          <i />
          <span class="pp-lt">
            <b>{r.title}</b> <span class="pp-sub">{r.what}</span>
          </span>
          <span class="pp-where-state" data-where-state={r.key}>
            {r.key === "tools" && node === undefined && error === undefined ? "…" : r.state}
          </span>
          <span class="r">
            {r.actions.map((a) =>
              a.kind === "sources" || a.kind === "connectors" ? (
                <a
                  key={a.kind}
                  href={settingsHash(project, a.kind === "sources" ? "sources" : "connectors")}
                >
                  {a.label}
                </a>
              ) : a.kind === "tools_off" ? (
                <button
                  key={a.kind}
                  type="button"
                  class="pp-link"
                  disabled={busy}
                  onClick={() => onAction(a)}
                >
                  {a.label}
                </button>
              ) : (
                <button
                  key={a.kind}
                  type="button"
                  class="ws-btn"
                  id={`pp-where-${r.key}-on`}
                  disabled={
                    busy || (a.kind === "tools_on" && (node === undefined || review !== undefined))
                  }
                  onClick={() => onAction(a)}
                >
                  {a.label}
                </button>
              ),
            )}
          </span>
        </div>
      ))}
      {review !== undefined ? (
        <section class="pp-box" id="pp-tools-review" aria-label="Approve GitHub's tools">
          <h3>Turn on GitHub's tools and steps in {project}?</h3>
          <p class="pp-lead">
            {review.probe.tools.length} tool{review.probe.tools.length === 1 ? "" : "s"}:{" "}
            {review.probe.tools.map((t) => t.name).join(", ")}
          </p>
          {review.probe.plugin !== undefined
            ? pluginMayDo(review.probe.plugin).map((l) => (
                <div
                  key={l.key}
                  class={`pp-line${l.risk === "high" ? " red" : ""}`}
                  data-perm={l.key}
                >
                  <i />
                  <span class="pp-lt">{l.text}</span>
                </div>
              ))
            : null}
          <p class="pp-lead">
            Approving lets its code run on the node with what is listed above, for the projects it
            is granted to. Agents of {project} get its tools and the github.pr step.
          </p>
          <div class="pp-actrow">
            <button
              type="button"
              class="ws-btn primary pp-btnlg"
              id="pp-tools-approve"
              disabled={busy}
              onClick={() => {
                const shown = review;
                void run(async () => {
                  try {
                    await finishTools(api, project, shown.id, shown.probe);
                  } finally {
                    // Approved, or refused (changed since it was shown): either way what was shown is gone.
                    setReview(undefined);
                  }
                });
              }}
            >
              Approve and turn on
            </button>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => setReview(undefined)}
            >
              Cancel
            </button>
          </div>
        </section>
      ) : null}
      {error !== undefined ? (
        <p class="ws-bad" id="pp-where-error">
          {error}
        </p>
      ) : null}
    </Section>
  );
}
