/** @jsxImportSource preact */
/**
 * The workspace setups of a project in its settings (TASK-8K3T, `docs/workspaces.md`, `docs/ui.md`): one card per
 * setup, with who it is for, its commands and what its sandbox is in each mode; a setup made or changed in three
 * steps (name and the commands after the clone; the blocks of each mode; a check of a real workspace, then Save);
 * the node's sign-in to a registry. The live workspaces are folded under the setups: they are rarely looked at.
 */
import type { RegistryView, SetupTryView, WorkspaceSetupView } from "@kodel-ai/node-client";
import type { SetupVolume, WorkspaceSetup } from "@kodel-ai/pipeline-core";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { InfoTip } from "./settings-frame";
import { Fold, Modal, Switch } from "./ui";
import {
  chosenBy,
  DEFAULT_SLUG,
  draftOf,
  emptyDraft,
  registryOf,
  type SetupDraft,
  sandboxLines,
  setupOf,
  spanText,
  stageLine,
  stepProblem,
  tryWords,
} from "./workspace-setups-model";
import { WorkspacesSection } from "./workspaces";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function WorkspaceSetupsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [setups, setSetups] = useState<WorkspaceSetupView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<SetupDraft | undefined>(undefined);
  const load = () =>
    api.workspaceSetups(project).then(
      (v) => {
        setSetups(v);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  useEffect(() => {
    setSetups(undefined);
    setEditing(undefined);
    void load();
  }, [project]);
  const defaults = setups?.find((s) => s.setup.slug === DEFAULT_SLUG)?.setup;

  if (editing !== undefined) {
    return (
      <SetupEditor
        project={project}
        draft={editing}
        taken={(setups ?? []).map((s) => s.setup.slug)}
        onDone={() => {
          setEditing(undefined);
          void load();
        }}
      />
    );
  }
  return (
    <section class="ws-set-sec" id="ws-set-setups">
      <div class="ws-src-head">
        <p class="ws-src-lead">
          How a new workspace of this project is set up: what runs in it first and what its sandbox
          is. Most projects need only Default.
        </p>
        <button
          type="button"
          class="ws-btn primary"
          id="ws-setup-add"
          onClick={() => setEditing(emptyDraft())}
        >
          Add a setup…
        </button>
      </div>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {setups === undefined ? (
        <p class="ws-faint">Reading the setups…</p>
      ) : setups.length === 0 ? (
        <p class="ws-src-empty" id="ws-setups-none">
          No setup yet: every workspace is made as it is, in the node's sandbox. Add Default to run
          commands in each new workspace or to give it an image of its own.
        </p>
      ) : (
        <div class="ws-src-list">
          {setups.map((v) => (
            <SetupCard
              key={v.setup.slug}
              view={v}
              defaults={defaults}
              onEdit={() => setEditing(draftOf(v.setup))}
              onDuplicate={() => {
                const d = draftOf(v.setup);
                delete d.slug;
                setEditing({ ...d, name: `${v.setup.name} copy` });
              }}
              onRemove={async () => {
                try {
                  await api.removeWorkspaceSetup(project, v.setup.slug);
                  await load();
                  return undefined;
                } catch (e) {
                  return messageOf(e);
                }
              }}
            />
          ))}
        </div>
      )}
      <Fold id="ws-workspaces-now" folded title="Workspaces now">
        <WorkspacesSection project={project} />
      </Fold>
    </section>
  );
}

function SetupCard(props: {
  view: WorkspaceSetupView;
  defaults: WorkspaceSetup | undefined;
  onEdit(): void;
  onDuplicate(): void;
  onRemove(): Promise<string | undefined>;
}) {
  const { setup } = props.view;
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const bc = setup.sandbox?.docker?.before_clone ?? [];
  return (
    <article class="ws-src-card" data-setup={setup.slug}>
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{setup.name}</b>
          <span class="ws-src-origin">{chosenBy(setup)}</span>
        </div>
        <span class={`ws-src-badge ${props.view.workspaces > 0 ? "t-ok" : "t-none"}`}>
          <span class="ws-src-dot" />
          {props.view.workspaces === 1 ? "1 workspace" : `${props.view.workspaces} workspaces`}
        </span>
      </div>
      <dl class="ws-src-dl">
        {bc.length > 0 ? (
          <div>
            <dt>Before the clone</dt>
            <dd>
              {bc.map((c) => (
                <code key={c} class="ws-mono ws-setup-cmd">
                  {c}
                </code>
              ))}
              <span class="ws-faint">
                Docker only
                {props.view.before_clone_s === undefined
                  ? ""
                  : ` · ${spanText(props.view.before_clone_s * 1000)}`}{" "}
                each workspace
              </span>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>After the clone</dt>
          <dd>
            {setup.post_setup.length === 0 ? (
              <span class="ws-faint">nothing</span>
            ) : (
              setup.post_setup.map((c) => (
                <code key={c} class="ws-mono ws-setup-cmd">
                  {c}
                </code>
              ))
            )}
          </dd>
        </div>
        {sandboxLines(props.view, props.defaults).map((l) => (
          <div key={l.mode}>
            <dt>{l.mode === "disk" ? "Disk" : "Docker"}</dt>
            <dd class={l.fromDefault ? "ws-faint" : undefined}>{l.text}</dd>
          </div>
        ))}
      </dl>
      {asking ? (
        <div class="ws-src-notice t-bad">
          <span>
            Remove the setup {setup.name}? Workspaces made with it stay.
            {setup.slug === DEFAULT_SLUG
              ? " Without Default, a task no other setup is chosen for cannot start."
              : ""}
          </span>
        </div>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="ws-src-acts">
        {asking ? (
          <>
            <button type="button" class="ws-btn" onClick={() => setAsking(false)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              onClick={() =>
                void props
                  .onRemove()
                  .then((e) => (e === undefined ? setAsking(false) : setError(e)))
              }
            >
              Remove
            </button>
          </>
        ) : (
          <>
            <button type="button" class="ws-btn" onClick={props.onEdit}>
              Edit
            </button>
            <button type="button" class="ws-btn quiet" onClick={props.onDuplicate}>
              Duplicate
            </button>
            <button type="button" class="ws-btn quiet" onClick={() => setAsking(true)}>
              Remove…
            </button>
          </>
        )}
      </div>
    </article>
  );
}

/** A list of commands: one row each, in order, and a field that adds one. */
function Commands(props: {
  label: string;
  list: string[];
  onChange(list: string[]): void;
  placeholder: string;
}) {
  const [typed, setTyped] = useState("");
  const add = () => {
    if (typed.trim() === "") return;
    props.onChange([...props.list, typed.trim()]);
    setTyped("");
  };
  return (
    <div class="ws-set-paths">
      {props.list.map((c, i) => (
        <div class="ws-set-path" key={`${i}-${c}`}>
          <span class="ws-mono">{c}</span>
          <button
            type="button"
            class="ws-btn quiet"
            aria-label={`Move ${c} up`}
            disabled={i === 0}
            onClick={() => {
              const next = [...props.list];
              [next[i - 1], next[i]] = [next[i] as string, next[i - 1] as string];
              props.onChange(next);
            }}
          >
            ↑
          </button>
          <button
            type="button"
            class="ws-btn quiet"
            aria-label={`Remove ${c}`}
            onClick={() => props.onChange(props.list.filter((_, j) => j !== i))}
          >
            ×
          </button>
        </div>
      ))}
      <div class="ws-set-path">
        <input
          class="ws-ap-input"
          aria-label={`Add to ${props.label}`}
          placeholder={props.placeholder}
          value={typed}
          onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" class="ws-btn quiet" disabled={typed.trim() === ""} onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

/** The folders of the node a block opens: where on the node, where inside (docker), read or write. */
function Volumes(props: {
  inContainer: boolean;
  list: SetupVolume[];
  onChange(list: SetupVolume[]): void;
}) {
  const [path, setPath] = useState("");
  const [to, setTo] = useState("");
  return (
    <div class="ws-set-paths">
      {props.list.map((v, i) => (
        <div class="ws-set-path" key={`${i}-${v.path}`}>
          <span class="ws-mono">
            {v.path}
            {props.inContainer ? ` → ${v.to ?? "same path"}` : ""}
          </span>
          <fieldset class="ws-seg" aria-label="Access">
            {(["read", "write"] as const).map((a) => (
              <button
                key={a}
                type="button"
                aria-pressed={v.access === a}
                onClick={() =>
                  props.onChange(props.list.map((x, j) => (j === i ? { ...x, access: a } : x)))
                }
              >
                {a === "read" ? "Read" : "Read and write"}
              </button>
            ))}
          </fieldset>
          <button
            type="button"
            class="ws-btn quiet"
            onClick={() => props.onChange(props.list.filter((_, j) => j !== i))}
          >
            ×
          </button>
        </div>
      ))}
      <div class="ws-set-path">
        <input
          class="ws-ap-input"
          aria-label="Folder on the node"
          placeholder="~/caches/gradle"
          value={path}
          onInput={(e) => setPath((e.target as HTMLInputElement).value)}
        />
        {props.inContainer ? (
          <input
            class="ws-ap-input"
            aria-label="Place in the container"
            placeholder="/root/.gradle (same path if empty)"
            value={to}
            onInput={(e) => setTo((e.target as HTMLInputElement).value)}
          />
        ) : null}
        <button
          type="button"
          class="ws-btn quiet"
          disabled={path.trim() === ""}
          onClick={() => {
            props.onChange([
              ...props.list,
              {
                path: path.trim(),
                ...(to.trim() === "" ? {} : { to: to.trim() }),
                access: "write",
              },
            ]);
            setPath("");
            setTo("");
          }}
        >
          Add a volume
        </button>
      </div>
    </div>
  );
}

function SetupEditor(props: {
  project: string;
  draft: SetupDraft;
  taken: string[];
  onDone(): void;
}) {
  const api = useClient();
  const [d, setD] = useState<SetupDraft>(props.draft);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<SetupTryView | undefined>(undefined);
  const [registries, setRegistries] = useState<RegistryView[]>([]);
  const [signingIn, setSigningIn] = useState(false);
  const [mode, setMode] = useState<string | undefined>(undefined);
  useEffect(() => {
    void api.registries().then(setRegistries, () => undefined);
    void api.sandbox().then(
      (s) => setMode(s.overridden ?? s.mode),
      () => undefined,
    );
  }, []);
  // A check is followed every two seconds while it runs.
  useEffect(() => {
    if (check?.state !== "running") return;
    const timer = setInterval(() => {
      void api.setupTry(props.project, check.id).then(setCheck, () => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [check?.id, check?.state]);
  const set = (patch: Partial<SetupDraft>) => setD({ ...d, ...patch });
  const problem = stepProblem(step, d, props.taken);
  const host = registryOf(d.image);
  const signedIn = registries.find((r) => r.host === host);
  const creating = props.draft.slug === undefined;

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const setup = setupOf(d);
      await api.putWorkspaceSetup(props.project, setup, creating ? undefined : setup.slug);
      if (check !== undefined)
        await api.stopSetupTry(props.project, check.id).catch(() => undefined);
      props.onDone();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const tryIt = async () => {
    setError(undefined);
    try {
      if (check !== undefined)
        await api.stopSetupTry(props.project, check.id).catch(() => undefined);
      setCheck(await api.trySetup(props.project, setupOf(d)));
    } catch (e) {
      setError(messageOf(e));
    }
  };

  return (
    <article class="ws-src-card ws-setup-editor" id="ws-setup-editor">
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{creating ? "New workspace setup" : `Edit ${props.draft.name}`}</b>
          <span class="ws-src-origin">Step by step; nothing is saved until the last step.</span>
        </div>
        <button type="button" class="ws-btn quiet" onClick={props.onDone}>
          Cancel
        </button>
      </div>
      <ol class="ws-src-steps">
        {(["Name and commands", "Sandbox", "Check and save"] as const).map((label, i) => (
          <li key={label} class={step === i + 1 ? "on" : step > i + 1 ? "done" : undefined}>
            {label}
          </li>
        ))}
      </ol>
      {step === 1 ? (
        <div class="ws-src-form">
          <label class="ws-src-field">
            <span class="ws-src-label">Name</span>
            <input
              class="ws-ap-input ws-src-input"
              value={d.name}
              disabled={!creating && d.slug === DEFAULT_SLUG}
              onInput={(e) => set({ name: (e.target as HTMLInputElement).value })}
            />
          </label>
          <div class="ws-src-field">
            <span class="ws-src-label">
              After the clone
              <InfoTip tip="Run once in the workspace, after every repository is cloned, before the agent starts: dependencies, a build. They run in every mode." />
            </span>
            <Commands
              label="After the clone"
              list={d.afterClone}
              placeholder="bun install --frozen-lockfile"
              onChange={(afterClone) => set({ afterClone })}
            />
          </div>
        </div>
      ) : null}
      {step === 2 ? (
        <div class="ws-src-form">
          <p class="ws-faint">
            Settings for each mode. The node runs {mode === undefined ? "one mode" : <b>{mode}</b>};
            the other block is kept for when its mode changes.
          </p>
          <section class={`ws-setup-mode${mode === "disk" ? " on" : ""}`}>
            <h4>
              Disk{" "}
              {mode === "disk" ? <span class="ws-src-badge t-ok">In use on this node</span> : null}
            </h4>
            <div class="ws-src-field">
              <span class="ws-src-label">
                Volumes
                <InfoTip tip="Folders of the node opened to the workspace at their own path. Only inside the node's shared folders for workspaces." />
              </span>
              <Volumes
                inContainer={false}
                list={d.diskVolumes}
                onChange={(diskVolumes) => set({ diskVolumes })}
              />
            </div>
          </section>
          <section class={`ws-setup-mode${mode === "docker" ? " on" : ""}`}>
            <h4>
              Docker{" "}
              {mode === "docker" ? (
                <span class="ws-src-badge t-ok">In use on this node</span>
              ) : null}
            </h4>
            <div class="ws-src-field">
              <span class="ws-src-label">
                A block of its own
                <InfoTip tip="Without one, the Default's block is used, or the node's default image." />
              </span>
              <span class="ws-src-ctl">
                <Switch
                  id="ws-setup-docker"
                  label="A block of its own"
                  checked={d.dockerOn}
                  onChange={(dockerOn) => set({ dockerOn })}
                />
              </span>
            </div>
            {d.dockerOn ? (
              <>
                <label class="ws-src-field">
                  <span class="ws-src-label">
                    Image
                    <InfoTip tip="Any image with git. The engines may come with it or be installed before the clone; any version works." />
                  </span>
                  <input
                    class="ws-ap-input ws-src-input"
                    placeholder="the node's default image"
                    value={d.image}
                    onInput={(e) => set({ image: (e.target as HTMLInputElement).value })}
                  />
                </label>
                <div class="ws-src-field">
                  <span class="ws-src-label">
                    Pull before each new workspace
                    <InfoTip tip="Takes the newest image of this name for each new workspace. A pull that fails refuses the start: the copy already on the node is not used." />
                  </span>
                  <span class="ws-src-ctl">
                    <Switch
                      id="ws-setup-pull"
                      label="Pull before each new workspace"
                      checked={d.pullAlways}
                      onChange={(pullAlways) => set({ pullAlways })}
                    />
                  </span>
                </div>
                <div class="ws-src-field">
                  <span class="ws-src-label">Registry sign-in</span>
                  <span class="ws-src-ctl">
                    {signedIn !== undefined ? (
                      <span class="ws-src-badge t-ok">
                        <span class="ws-src-dot" />
                        {host} (from the image) · {signedIn.username}
                      </span>
                    ) : (
                      <span class="ws-faint">{host}: the node's own docker sign-in</span>
                    )}
                    <button type="button" class="ws-btn quiet" onClick={() => setSigningIn(true)}>
                      {signedIn === undefined ? "Sign in…" : "Change…"}
                    </button>
                  </span>
                </div>
                <div class="ws-src-field">
                  <span class="ws-src-label">
                    Before the clone
                    <InfoTip tip="Run as root in a copy of the image before the repositories are cloned: system packages, SDKs, the engines. The result becomes the workspace's image." />
                  </span>
                  <div class="ws-set-paths">
                    <Commands
                      label="Before the clone"
                      list={d.beforeClone}
                      placeholder="npm install -g @anthropic-ai/claude-code"
                      onChange={(beforeClone) => set({ beforeClone })}
                    />
                    {d.beforeClone.length > 0 ? (
                      <p class="ws-src-notice t-wait">
                        <span>
                          Runs for every new workspace. If these commands rarely change, build them
                          into your own image: workspaces start faster and take less disk.
                        </span>
                      </p>
                    ) : null}
                  </div>
                </div>
                <div class="ws-src-field">
                  <span class="ws-src-label">
                    Limits
                    <InfoTip tip="Off: a workspace may use all the memory and CPUs of the node." />
                  </span>
                  <span class="ws-src-ctl">
                    <Switch
                      id="ws-setup-limits"
                      label="Limits"
                      checked={d.limitsOn}
                      onChange={(limitsOn) => set({ limitsOn })}
                    />
                  </span>
                </div>
                {d.limitsOn ? (
                  <div class="ws-set-path">
                    <label class="ws-src-field">
                      <span class="ws-src-label">Memory</span>
                      <input
                        class="ws-ap-input ws-set-short"
                        value={d.memory}
                        onInput={(e) => set({ memory: (e.target as HTMLInputElement).value })}
                      />
                    </label>
                    <label class="ws-src-field">
                      <span class="ws-src-label">CPUs</span>
                      <input
                        class="ws-ap-input ws-set-short"
                        value={d.cpus}
                        onInput={(e) => set({ cpus: (e.target as HTMLInputElement).value })}
                      />
                    </label>
                  </div>
                ) : null}
                <div class="ws-src-field">
                  <span class="ws-src-label">
                    Volumes
                    <InfoTip tip="A folder of the node mounted into the container. Only inside the node's shared folders for workspaces." />
                  </span>
                  <Volumes
                    inContainer
                    list={d.dockerVolumes}
                    onChange={(dockerVolumes) => set({ dockerVolumes })}
                  />
                </div>
              </>
            ) : null}
          </section>
        </div>
      ) : null}
      {step === 3 ? (
        <div class="ws-src-form" id="ws-setup-check">
          <p class="ws-faint">
            Try it makes a real workspace with this setup, as a start would, and checks that git and
            an engine answer in it. It takes no place among the node's agents; the workspace goes
            when you leave this step.
          </p>
          {check === undefined ? null : (
            <div class="ws-setup-try" data-state={check.state}>
              <p
                class={
                  check.state === "failed" ? "ws-bad" : check.state === "done" ? "" : "ws-faint"
                }
              >
                {tryWords(check)}
              </p>
              <ol class="ws-setup-stages">
                {(check.workspace?.setup ?? []).map((s, i) => {
                  const line = stageLine(s);
                  return (
                    <li key={`${i}-${s.stage}`} class={line.state}>
                      <b>{line.mark}</b>
                      <span>{line.text}</span>
                      <span class="ws-faint">{line.span ?? ""}</span>
                    </li>
                  );
                })}
              </ol>
              {check.log !== "" ? <pre class="ws-setup-log">{check.log}</pre> : null}
            </div>
          )}
        </div>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <div class="ws-src-acts">
        {step > 1 ? (
          <button type="button" class="ws-btn quiet" onClick={() => setStep((step - 1) as 1 | 2)}>
            Back
          </button>
        ) : null}
        {step === 3 ? (
          <>
            <button
              type="button"
              class="ws-btn"
              disabled={check?.state === "running"}
              onClick={() => void tryIt()}
            >
              {check === undefined ? "Try it" : "Try again"}
            </button>
            {check?.state === "running" ? (
              <button
                type="button"
                class="ws-btn quiet"
                onClick={() =>
                  void api.stopSetupTry(props.project, check.id).then(setCheck, () => undefined)
                }
              >
                Stop
              </button>
            ) : null}
          </>
        ) : null}
        <span class="ws-sp" />
        {step < 3 ? (
          <button
            type="button"
            class="ws-btn primary"
            disabled={problem !== undefined}
            title={problem ?? ""}
            onClick={() => setStep((step + 1) as 2 | 3)}
          >
            {step === 1 ? "Next: sandbox" : "Next: check"}
          </button>
        ) : (
          <button
            type="button"
            class="ws-btn primary"
            id="ws-setup-save"
            disabled={busy || check?.state === "running"}
            title={
              check?.state === "running" ? "Waiting for the check; you can save without one" : ""
            }
            onClick={() => void save()}
          >
            Save setup
          </button>
        )}
      </div>
      {signingIn ? (
        <RegistrySignIn
          host={host}
          onClose={(r) => {
            setSigningIn(false);
            if (r !== undefined) setRegistries([...registries.filter((x) => x.host !== r.host), r]);
          }}
        />
      ) : null}
    </article>
  );
}

function RegistrySignIn(props: { host: string; onClose(signed?: RegistryView): void }) {
  const api = useClient();
  const [host, setHost] = useState(props.host);
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Modal
      usage="registry_sign_in"
      title="Sign in to a registry"
      onClose={() => props.onClose()}
      actions={
        <>
          <button type="button" class="ws-btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button
            type="button"
            class="ws-btn primary"
            disabled={busy || host.trim() === "" || user.trim() === "" || password === ""}
            onClick={() => {
              setBusy(true);
              setError(undefined);
              void api.signInRegistry(host.trim(), user.trim(), password).then(
                (r) => props.onClose(r),
                (e) => {
                  setBusy(false);
                  setError(messageOf(e));
                },
              );
            }}
          >
            {busy ? "Signing in…" : "Sign in and check"}
          </button>
        </>
      }
    >
      <label class="ws-src-field">
        <span class="ws-src-label">Registry</span>
        <input
          class="ws-ap-input"
          value={host}
          onInput={(e) => setHost((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="ws-src-field">
        <span class="ws-src-label">User</span>
        <input
          class="ws-ap-input"
          autoComplete="off"
          value={user}
          onInput={(e) => setUser((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="ws-src-field">
        <span class="ws-src-label">Password or token</span>
        <input
          class="ws-ap-input"
          type="password"
          autoComplete="off"
          value={password}
          onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
        />
      </label>
      <p class="ws-src-notice t-wait">
        <span>
          Kept as a secret of this node and never shown again; sent only to{" "}
          {host || "this registry"}, only to pull.
        </span>
      </p>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </Modal>
  );
}
