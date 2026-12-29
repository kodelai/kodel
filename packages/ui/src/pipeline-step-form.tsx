/** @jsxImportSource preact */
/**
 * The parts of a step's form that come from its kind: the kinds a step can be added with (kodel's own and those of the
 * project's plugins), the settings a kind takes, and whether the step may push (`push: true`).
 */
import type {
  PipelineEdit,
  PipelineNodeSpec,
  PipelineSpecView,
  PipelineStepKindView,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { INSTALLED_CHANGED_EVENT } from "./installed";
import { ownSettingsText, switchGithub } from "./installed-model";
import { waitForGithubStep } from "./pipeline-session";
import {
  addProblem,
  kindGroups,
  PIPELINE_NAME,
  pushWarning,
  settingOf,
  settingValues,
} from "./pipelines-model";
import { openNodePluginSettings } from "./plugin-screen";
import { fieldLabel, GITHUB_CONNECTOR } from "./plugin-screen-model";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";
import { Switch } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The kinds a step can have in a project; read again when a plugin is turned on or off. */
export function useStepKinds(project: string): PipelineStepKindView[] | undefined {
  const api = useClient();
  const [kinds, setKinds] = useState<PipelineStepKindView[] | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setKinds(undefined);
    const read = () =>
      void api.pipelines(project).then(
        (l) => live && setKinds(l.step_kinds),
        () => undefined,
      );
    read();
    window.addEventListener(INSTALLED_CHANGED_EVENT, read);
    return () => {
      live = false;
      window.removeEventListener(INSTALLED_CHANGED_EVENT, read);
    };
  }, [project]);
  return kinds;
}

/** Turns GitHub on in the project and waits until its steps can be used there. */
export function TurnOnGithub(props: {
  project: string;
  id: string;
  /** Once its steps can be used. */
  onDone?: () => void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const turnOn = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const done = await switchGithub(
        api,
        props.project,
        true,
        (row) => globalThis.confirm?.(`Turn on in ${row.name}?\n${ownSettingsText(row)}`) ?? true,
      );
      if (done === undefined) return;
      await waitForGithubStep(api, props.project);
      window.dispatchEvent(
        new CustomEvent(INSTALLED_CHANGED_EVENT, { detail: { plugin: GITHUB_CONNECTOR } }),
      );
      props.onDone?.();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        class="ws-btn"
        id={props.id}
        disabled={busy}
        onClick={() => void turnOn()}
      >
        {busy ? "Turning on…" : "Turn on GitHub"}
      </button>
      {error === undefined ? null : <span class="ws-bad pl-small">{error}</span>}
    </>
  );
}

/** A step put after another one, of any kind the project has. */
export function AddStep(props: {
  project: string;
  slug: string;
  spec: PipelineSpecView;
  onAdd: (slug: string, kind: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState("agent");
  const kinds = useStepKinds(props.project);
  if (!open) {
    return (
      <button type="button" class="ws-btn" id="pl-add-step" onClick={() => setOpen(true)}>
        + Step after {props.slug}
      </button>
    );
  }
  const problem =
    slug === ""
      ? ""
      : !PIPELINE_NAME.test(slug)
        ? "lowercase letters, digits, dashes"
        : props.spec.nodes.some((n) => n.slug === slug)
          ? "taken"
          : "";
  const groups = kindGroups(kinds);
  const chosen = groups.flatMap((g) => g.kinds).find((k) => k.kind === kind);
  const plugin = chosen?.off === undefined ? undefined : chosen.plugin;
  const before = addProblem(props.spec, props.slug, kind);
  return (
    <div class="pl-addstep">
      <input
        class="ws-ap-input"
        id="pl-new-step"
        placeholder="slug"
        aria-label="Slug of the new step"
        value={slug}
        {...PLAIN_TEXT}
        onInput={(e) => setSlug((e.target as HTMLInputElement).value.trim().toLowerCase())}
      />
      <select
        class="pl-select"
        id="pl-new-kind"
        aria-label="Kind of the new step"
        value={kind}
        onChange={(e) => setKind((e.target as HTMLSelectElement).value)}
      >
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.kinds.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.title}
                {k.off === undefined ? "" : " (off)"}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <button
        type="button"
        class="ws-btn primary"
        id="pl-new-add"
        data-track="step_add"
        disabled={
          slug === "" || problem !== "" || before !== undefined || chosen?.off !== undefined
        }
        onClick={() => {
          props.onAdd(slug, kind);
          setOpen(false);
          setSlug("");
        }}
      >
        Add
      </button>
      {problem ? <span class="ws-bad pl-small">{problem}</span> : null}
      {chosen?.description === undefined ? null : (
        <p class="ws-faint pl-small pl-kindline">{chosen.description}</p>
      )}
      {before === undefined ? null : <p class="ws-bad pl-small pl-kindline">{before}</p>}
      {plugin === undefined ? null : (
        <div class="pl-kindoff" id="pl-kind-off">
          <span>
            {plugin.title} is off in {props.project}
          </span>
          {plugin.id === GITHUB_CONNECTOR ? (
            <TurnOnGithub project={props.project} id="pl-kind-on" />
          ) : (
            <button
              type="button"
              class="ws-btn"
              id="pl-kind-on"
              title={chosen?.off}
              onClick={() => openNodePluginSettings(plugin.id, props.project)}
            >
              Open {plugin.title}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The settings of a step's kind, and whether it may push. */
export function StepSettings(props: {
  project: string;
  spec: PipelineSpecView;
  node: PipelineNodeSpec;
  editing: boolean;
  set: (path: (string | number)[], value: unknown) => void;
}) {
  const { spec, node, editing, set } = props;
  const kinds = useStepKinds(props.project);
  const kind = kinds?.find((k) => k.kind === node.kind);
  const fields = Object.entries(kind?.settings?.properties ?? {});
  const pushes = kind?.push === true || node.push === true || node.push_missing === true;
  if (fields.length === 0 && !pushes) return null;
  const values = settingValues(node, kind);
  const at = (name: string) =>
    kind?.settings_at === undefined ? [name] : [kind.settings_at, name];
  const people = spec.nodes.filter((n) => n.kind === "human").map((n) => n.slug);
  return (
    <section class="tf-sec pl-form pl-sets" id="pl-step-settings">
      <h3>Settings</h3>
      {fields.map(([name, prop]) => {
        const label = fieldLabel(name, prop);
        const value = values[name];
        // The step a merge stands on is one of the pipeline's own.
        const choices =
          node.kind === "merge" && name === "approval" ? people : prop.enum?.map(String);
        return (
          <div class="pl-row" key={name} data-setting={name}>
            <div class="pl-rname">
              {label}
              {prop.description === undefined ? null : <InfoTip tip={prop.description} />}
            </div>
            <div class="pl-rval">
              {!editing ? (
                <span>
                  {typeof value === "boolean" ? (value ? "Yes" : "No") : String(value ?? "—")}
                </span>
              ) : prop.type === "boolean" ? (
                <Switch label={label} checked={value === true} onChange={(v) => set(at(name), v)} />
              ) : choices !== undefined ? (
                <select
                  class="pl-select wide"
                  aria-label={label}
                  value={String(value ?? "")}
                  onChange={(e) =>
                    set(at(name), settingOf(prop, (e.target as HTMLSelectElement).value))
                  }
                >
                  {value === undefined ? <option value="">—</option> : null}
                  {choices.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              ) : (
                <SettingLine
                  key={`${node.slug}:${name}`}
                  label={label}
                  number={prop.type === "integer" || prop.type === "number"}
                  value={value === undefined ? "" : String(value)}
                  onCommit={(v) => set(at(name), settingOf(prop, v))}
                />
              )}
            </div>
          </div>
        );
      })}
      {pushes ? (
        <div class="pl-row" data-setting="push">
          <div class="pl-rname">
            Allow push
            <InfoTip tip="push: true. The step may push the run's branch." />
          </div>
          <div class="pl-rval">
            {editing ? (
              <span data-track="step_push">
                <Switch
                  id="pl-step-push"
                  label="Allow push"
                  checked={node.push === true}
                  onChange={(v) => set(["push"], v ? true : undefined)}
                />
              </span>
            ) : (
              <span>{node.push === true ? "Yes" : "No"}</span>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function SettingLine(props: {
  label: string;
  value: string;
  number: boolean;
  onCommit: (value: string) => void;
}) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  const commit = () => {
    if (text !== props.value) props.onCommit(text);
  };
  return (
    <input
      class="ws-ap-input pl-line"
      aria-label={props.label}
      inputMode={props.number ? "numeric" : undefined}
      value={text}
      {...PLAIN_TEXT}
      onInput={(e) => setText((e.target as HTMLInputElement).value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

/** The steps that cannot do their work without `push: true`, each with the button that allows it (G-29). */
export function PushWarnings(props: {
  spec: PipelineSpecView | undefined;
  /** Only this step's. */
  only?: string;
  onAllow?: (edits: PipelineEdit[]) => void;
}) {
  const steps = (props.spec?.nodes ?? []).flatMap((node, i) =>
    node.push_missing === true && (props.only === undefined || props.only === node.slug)
      ? [{ node, i }]
      : [],
  );
  if (steps.length === 0) return null;
  const allow = props.onAllow;
  return (
    <div class="pl-warns">
      {steps.map(({ node, i }) => (
        <div class="pl-warn" key={node.slug} data-push-missing={node.slug}>
          <span class="tf-st waiting">!</span>
          <span>
            {props.only === undefined ? <b>{node.slug} · </b> : null}
            {pushWarning(node.kind)}
          </span>
          {allow === undefined ? null : (
            <button
              type="button"
              class="ws-btn"
              data-track="step_push"
              onClick={() => allow([{ op: "set", path: ["nodes", i, "push"], value: true }])}
            >
              Allow push on this step
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
