/** @jsxImportSource preact */
/**
 * Which pipeline takes a task when the node starts tasks on its own: the project's `serve.start` rules, in order
 * (`docs/serve.md`, "The `serve` block"), sent whole with `POST /v1/projects/{id}/serve-start`. The three states the
 * node keeps apart are three choices here: no rule (the one-pipeline default), nothing on its own (`[]`), and rules.
 */
import { ApiError, type ProjectSettingsView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import {
  modeWords,
  moved,
  newRule,
  type RuleDraft,
  type RulesDraft,
  type RulesMode,
  type RulesRefusal,
  refusalOf,
  rulesDraftOf,
  rulesProblem,
  ruleWords,
  sameRules,
  startOf,
  withValue,
} from "./serve-rules-model";
import { InfoTip, Row } from "./settings-frame";
import { Switch } from "./ui";

const MODES: { value: RulesMode; title: string; text: string }[] = [
  {
    value: "default",
    title: "Default",
    text: "No rule written: a project with one pipeline starts your approved todo tasks with it.",
  },
  { value: "rules", title: "By rules", text: "Your rules say which pipeline takes which task." },
  {
    value: "none",
    title: "Nothing on its own",
    text: "The node starts no task by itself; you start them by hand.",
  },
];

/** The pipelines the project reads now, from where its settings keep them. */
const pipelinesOf = (view: ProjectSettingsView): string[] =>
  view.settings.pipelines?.store === "project"
    ? view.pipelines.in_project
    : view.pipelines.on_machine;

export function ServeRulesSection(props: {
  project: string;
  view: ProjectSettingsView;
  onSaved: (view: ProjectSettingsView) => void;
}) {
  const api = useClient();
  const { view } = props;
  /** The settings the draft was made from: a save names their rules (`base`), and the draft is compared with them. */
  const [basis, setBasis] = useState(view);
  const read = basis.settings.serve;
  const [draft, setDraft] = useState<RulesDraft>(() => rulesDraftOf(read?.start));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [refusal, setRefusal] = useState<RulesRefusal | undefined>(undefined);
  const restart = (next: ProjectSettingsView) => {
    setBasis(next);
    setDraft(rulesDraftOf(next.settings.serve?.start));
  };
  // The screen reads the settings again (another section saved): a draft with nothing unsaved follows them; one with
  // changes stays, and if the rules themselves changed meanwhile the card says so instead of dropping the changes.
  useEffect(() => {
    if (view === basis) return;
    const clean = sameRules(rulesDraftOf(basis.settings.serve?.start), draft);
    if (clean) restart(view);
    else if (view.settings.serve?.hash === basis.settings.serve?.hash) setBasis(view);
    else setRefusal(refusalOf("serve_changed", ""));
  }, [view]);

  const pipelines = pipelinesOf(view);
  const sources = view.settings.tasks.sources.map((s) => s.name);
  const changed = !sameRules(rulesDraftOf(read?.start), draft);
  const problem = rulesProblem(draft);
  const unreadable = read?.problem;
  const inCheckout = view.settings.serve?.in_checkout;
  const reload = async () => {
    setBusy(true);
    try {
      const next = await api.projectSettings(props.project);
      restart(next);
      setRefusal(undefined);
      setSaved(false);
      props.onSaved(next);
    } catch (e) {
      setRefusal(refusalOf(undefined, e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const change = (next: RulesDraft) => {
    setDraft(next);
    setSaved(false);
    setRefusal(undefined);
  };
  const setRule = (i: number, part: Partial<RuleDraft>) =>
    change({ ...draft, rules: draft.rules.map((r, j) => (j === i ? { ...r, ...part } : r)) });
  const pick = (mode: RulesMode) =>
    change({
      mode,
      // A list with nothing in it starts nothing: choosing rules starts with one, of the first pipeline.
      rules: mode === "rules" && draft.rules.length === 0 ? [newRule(pipelines)] : draft.rules,
    });

  const save = async () => {
    setBusy(true);
    setRefusal(undefined);
    try {
      const next = await api.setServeStart(props.project, startOf(draft), read?.hash);
      restart(next);
      props.onSaved(next);
      setSaved(true);
    } catch (e) {
      setRefusal(
        refusalOf(
          e instanceof ApiError ? e.code : undefined,
          e instanceof Error ? e.message : String(e),
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const disabledWhy = unreadable
    ? "The rules cannot be read"
    : inCheckout !== undefined || refusal?.inCheckout
      ? "The rules are in the project's checkout: change them there"
      : refusal?.changed
        ? "The rules changed elsewhere: reload them first"
        : !changed
          ? "Nothing changed"
          : problem;
  const locked = inCheckout !== undefined || unreadable !== undefined;

  return (
    <form
      class="ws-set-sec ws-rules"
      id="ws-set-rules"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabledWhy === undefined && !busy) void save();
      }}
    >
      <div class="ws-rules-head">
        <div>
          <h2 class="ws-set-h">Which pipeline takes a task</h2>
          <p class="ws-cfg-lead">
            When the node starts tasks on its own (Autostart), these rules choose the pipeline.
          </p>
        </div>
        <div class="ws-set-acts">
          <span class="ws-faint" id="ws-rules-saved">
            {saved ? "Saved." : changed ? "Not saved yet" : ""}
          </span>
          <button
            type="submit"
            class="ws-btn primary"
            id="ws-rules-save"
            disabled={disabledWhy !== undefined || busy}
            title={disabledWhy ?? ""}
          >
            {busy ? "Saving…" : "Save rules"}
          </button>
        </div>
      </div>
      {unreadable !== undefined ? (
        <p class="ws-bad" id="ws-rules-unreadable">
          The node cannot read this project's rules: {unreadable}
        </p>
      ) : null}
      {inCheckout !== undefined ? (
        <p class="ws-rules-where" id="ws-rules-in-checkout">
          This project's rules are in its checkout, in <code>{inCheckout}</code>. Change them in
          that file and commit; the window shows them but does not write them.
        </p>
      ) : null}
      {refusal !== undefined &&
      refusal.rule === undefined &&
      !(inCheckout && refusal.inCheckout) ? (
        <p class="ws-bad" id="ws-rules-error">
          {refusal.text}
          {refusal.changed ? (
            <>
              {" "}
              <button
                type="button"
                class="ws-btn"
                id="ws-rules-reload"
                disabled={busy}
                onClick={() => void reload()}
              >
                Reload the rules
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <fieldset class="ws-rules-body" disabled={locked}>
        <Row name="What the node starts" tip={MODES.map((m) => `${m.title}: ${m.text}`).join("\n")}>
          <fieldset class="ws-seg" aria-label="What the node starts on its own">
            {MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                data-rules-mode={m.value}
                aria-pressed={draft.mode === m.value}
                title={m.text}
                onClick={() => pick(m.value)}
              >
                {m.title}
              </button>
            ))}
          </fieldset>
          <span class="ws-set-note ws-rules-means" id="ws-rules-means">
            {modeWords(draft.mode, pipelines)}
          </span>
        </Row>
        {draft.mode === "rules" ? (
          <ol class="ws-rules-list" id="ws-rules-list">
            {draft.rules.map((rule, i) => (
              <RuleCard
                key={rule.uid}
                rule={rule}
                index={i}
                count={draft.rules.length}
                pipelines={pipelines}
                sources={sources}
                {...(refusal?.rule === i ? { error: refusal.text } : {})}
                onChange={(part) => setRule(i, part)}
                onMove={(by) => change({ ...draft, rules: moved(draft.rules, i, by) })}
                onRemove={() => change({ ...draft, rules: draft.rules.filter((_, j) => j !== i) })}
              />
            ))}
            {draft.rules.length === 0 ? (
              <li class="ws-faint" id="ws-rules-empty">
                No rule yet: add the first, or choose Nothing on its own.
              </li>
            ) : null}
            <li>
              <button
                type="button"
                class="ws-btn"
                id="ws-rules-add"
                disabled={pipelines.length === 0}
                title={pipelines.length === 0 ? "The project has no pipeline yet" : ""}
                onClick={() => change({ ...draft, rules: [...draft.rules, newRule(pipelines)] })}
              >
                Add a rule
              </button>
            </li>
          </ol>
        ) : null}
      </fieldset>
      {problem !== undefined && changed ? (
        <p class="ws-bad ws-set-note" id="ws-rules-problem">
          {problem}.
        </p>
      ) : null}
    </form>
  );
}

function RuleCard(props: {
  rule: RuleDraft;
  index: number;
  count: number;
  pipelines: string[];
  sources: string[];
  error?: string;
  onChange: (part: Partial<RuleDraft>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { rule, index } = props;
  const [more, setMore] = useState(
    rule.statuses.length > 0 ||
      rule.priorities.length > 0 ||
      rule.parent !== "" ||
      rule.engine !== "",
  );
  // A pipeline the rule names but the project does not read is kept as an option, so the card says it as it is.
  const pipelines =
    props.pipelines.includes(rule.pipeline) || rule.pipeline === ""
      ? props.pipelines
      : [rule.pipeline, ...props.pipelines];
  const sources = [...props.sources, ...rule.sources.filter((s) => !props.sources.includes(s))];
  return (
    <li class="ws-src-card ws-rule" data-rule={index}>
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>
            {index + 1}. {rule.pipeline === "" ? "No pipeline" : rule.pipeline}
          </b>
          <span class="ws-src-origin">{ruleWords(rule)}</span>
        </div>
        <div class="ws-src-acts">
          <button
            type="button"
            class="ws-btn"
            data-rule-up={index}
            disabled={index === 0}
            title={index === 0 ? "It is the first rule" : "Asked before the rule above it"}
            aria-label={`Move rule ${index + 1} up`}
            onClick={() => props.onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            class="ws-btn"
            data-rule-down={index}
            disabled={index === props.count - 1}
            title={
              index === props.count - 1 ? "It is the last rule" : "Asked after the rule below it"
            }
            aria-label={`Move rule ${index + 1} down`}
            onClick={() => props.onMove(1)}
          >
            ↓
          </button>
          <button
            type="button"
            class="ws-btn danger"
            data-rule-remove={index}
            onClick={props.onRemove}
          >
            Remove
          </button>
        </div>
      </div>
      {props.error !== undefined ? (
        <p class="ws-bad" data-rule-error={index}>
          {props.error}
        </p>
      ) : null}
      <Field label="Pipeline" help="The pipeline a task this rule takes is started with.">
        <Picker
          id={`ws-rule-pipeline-${index}`}
          class="ws-src-pick"
          label={`Pipeline of rule ${index + 1}`}
          value={rule.pipeline}
          placeholder="Choose a pipeline"
          options={pipelines.map((p) => ({
            value: p,
            label: props.pipelines.includes(p) ? p : `${p} (not in this project)`,
          }))}
          onChange={(pipeline) => props.onChange({ pipeline })}
        />
      </Field>
      {sources.length > 1 ? (
        <Field
          label="From the sources"
          help="The task sources whose tasks it takes. None ticked: tasks of every source."
        >
          <div class="ws-rule-sources">
            {sources.map((s) => (
              <label key={s} class="ws-set-files">
                <input
                  type="checkbox"
                  data-rule-source={s}
                  checked={rule.sources.includes(s)}
                  onChange={(e) => {
                    const on = (e.target as HTMLInputElement).checked;
                    props.onChange({
                      sources: on
                        ? sources.filter((x) => x === s || rule.sources.includes(x))
                        : rule.sources.filter((x) => x !== s),
                    });
                  }}
                />
                <span>
                  {s}
                  {props.sources.includes(s) ? "" : " (not in this project)"}
                </span>
              </label>
            ))}
            {rule.sources.length === 0 ? <span class="ws-faint">Every source</span> : null}
          </div>
        </Field>
      ) : null}
      <Field
        label="Tasks not approved yet"
        help="Off: only a task you approved (a task an agent made or changed waits for your approval). On: it also takes a task that waits."
      >
        <Switch
          label={`Rule ${index + 1} also takes tasks not approved yet`}
          checked={rule.anyApproval}
          onChange={(anyApproval) => props.onChange({ anyApproval })}
        />
      </Field>
      <div class="ws-src-more">
        <button
          type="button"
          class="ws-src-disclose"
          aria-expanded={more}
          data-rule-more={index}
          onClick={() => setMore(!more)}
        >
          <span class={`ws-src-caret ${more ? "open" : ""}`} aria-hidden="true" />
          More conditions
        </button>
        {more ? (
          <>
            <Field
              label="Statuses"
              help="The exact status names of the tracker it takes; Enter after each. Empty: todo."
            >
              <ListInput
                kind="statuses"
                index={index}
                label={`Statuses of rule ${index + 1}`}
                placeholder="todo"
                values={rule.statuses}
                onChange={(statuses) => props.onChange({ statuses })}
              />
            </Field>
            <Field
              label="Priorities"
              help="It takes a task of any of these priorities; Enter after each. Empty: any priority."
            >
              <ListInput
                kind="priorities"
                index={index}
                label={`Priorities of rule ${index + 1}`}
                placeholder="urgent"
                values={rule.priorities}
                onChange={(priorities) => props.onChange({ priorities })}
              />
            </Field>
            <Field
              label="Under the task"
              help="Only the direct children of this task. Empty: any task."
            >
              <input
                class="ws-ap-input"
                data-rule-parent={index}
                aria-label={`Parent task of rule ${index + 1}`}
                placeholder="TASK-AB12"
                value={rule.parent}
                {...PLAIN_TEXT}
                onInput={(e) => props.onChange({ parent: (e.target as HTMLInputElement).value })}
              />
            </Field>
            {rule.engine !== "" ? (
              <Field
                label="Agent"
                help="The engine of the agent this rule starts. It is set in the config file; a save keeps it."
              >
                <span data-rule-engine={index}>{rule.engine}</span>
              </Field>
            ) : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

/**
 * A list of names, each a chip with its ×, and a field that adds one: Enter, a comma or leaving the field ends a value,
 * so a typed name never holds a comma, and a name read with one stays whole.
 */
function ListInput(props: {
  kind: string;
  index: number;
  label: string;
  placeholder: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const [text, setText] = useState("");
  const add = () => {
    const next = withValue(props.values, text);
    setText("");
    if (next.length !== props.values.length) props.onChange(next);
  };
  return (
    <div class="ws-rule-list" data-rule-list={`${props.kind}-${props.index}`}>
      {props.values.map((v) => (
        <span key={v} class="ws-rule-chip">
          {v}
          <button
            type="button"
            aria-label={`Remove ${v}`}
            data-rule-chip-remove={v}
            onClick={() => props.onChange(props.values.filter((x) => x !== v))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        class="ws-ap-input"
        {...{ [`data-rule-${props.kind}`]: props.index }}
        aria-label={props.label}
        placeholder={props.values.length === 0 ? props.placeholder : "Add another"}
        value={text}
        {...PLAIN_TEXT}
        onInput={(e) => {
          // A comma ends a value however it came (typed, pasted): what is before it is added, the rest stays typed.
          const parts = (e.target as HTMLInputElement).value.split(",");
          const rest = parts.pop() ?? "";
          if (parts.length > 0) {
            const next = parts.reduce<string[]>(
              (all, part) => withValue(all, part),
              [...props.values],
            );
            if (next.length !== props.values.length) props.onChange(next);
          }
          setText(rest);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && text === "" && props.values.length > 0) {
            props.onChange(props.values.slice(0, -1));
          }
        }}
        onBlur={add}
      />
    </div>
  );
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
