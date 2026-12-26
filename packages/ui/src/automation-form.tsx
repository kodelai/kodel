/** @jsxImportSource preact */
/**
 * The form of an automation, the same for a new one and a change. What is typed is kept while the page lives: a panel
 * that is drawn again finds it, and a form with changes is not closed under them.
 */
import { ApiError, type AutomationView } from "@kodel-ai/node-client";
import type { ModelChoice } from "@kodel-ai/pipeline-core";
import { AUTOMATION_ENGINES, WEEKDAYS } from "@kodel-ai/pipeline-core/automations";
import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { messageOf } from "./automation-parts";
import {
  AUTOMATION_PANEL_EVENT,
  type AutomationDraft,
  type AutomationEngine,
  type AutomationPanelDetail,
  blankDraft,
  browserZone,
  comingOf,
  DAY_WORDS,
  type DraftField,
  draftOfSpec,
  draftProblem,
  type FieldMark,
  momentWords,
  otherWords,
  runsOnOf,
  sameDraft,
  specOfDraft,
  zoneNote,
  zonesOf,
} from "./automations-model";
import { useClient } from "./context";
import { effortLabel } from "./manager-options";
import type { NodeData } from "./node-data";
import { holdsRef, type Layout } from "./panels-model";
import { Picker, type PickerOption } from "./picker";
import { InfoTip } from "./settings-frame";
import { useSkills } from "./skills";
import { Switch } from "./ui";
import type { WinRef } from "./workspace-model";

// ── what is typed ───────────────────────────────────────────────────────────

interface Kept {
  draft: AutomationDraft;
  base: AutomationDraft;
  /** The version the change is made from. */
  rev?: number;
}
const forms = new Map<string, Kept>();
/** Says to a form that something would have closed it. */
const REFUSED_EVENT = "kodel:automation-form-refused";

const isDirty = (id: string): boolean => {
  const kept = forms.get(id);
  return kept !== undefined && !sameDraft(kept.draft, kept.base);
};
const refOf = (id: string): WinRef => ({ kind: "automation-form", id });

/** Another node: what was typed for the last one means nothing here. */
export const dropForms = (): void => forms.clear();

/** Whether a new layout of the panels closes no form that has changes; the form says why when it would. */
export function keepsForms(old: Layout, next: Layout): boolean {
  const lost = [...forms.keys()].filter(
    (id) => isDirty(id) && holdsRef(old, refOf(id)) && !holdsRef(next, refOf(id)),
  );
  for (const id of lost) {
    queueMicrotask(() => window.dispatchEvent(new CustomEvent(REFUSED_EVENT, { detail: id })));
  }
  return lost.length === 0;
}

export function goPanel(from: WinRef, to?: WinRef): void {
  const detail: AutomationPanelDetail = to === undefined ? { from } : { from, to };
  window.dispatchEvent(new CustomEvent(AUTOMATION_PANEL_EVENT, { detail }));
}

// ── the parts ───────────────────────────────────────────────────────────────

export function Field(props: {
  label: string;
  id?: string;
  tip?: string;
  /** What a proposal changes in it. */
  mark?: FieldMark;
  children: ComponentChildren;
}) {
  return (
    <div class={`au-f${props.mark?.on === true ? " chg" : ""}`}>
      <span class="au-lab">
        {props.id === undefined ? props.label : <label for={props.id}>{props.label}</label>}
        {props.tip === undefined ? null : <InfoTip tip={props.tip} />}
      </span>
      {props.children}
      {props.mark === undefined ? null : <WasNote label={props.label} mark={props.mark} />}
    </div>
  );
}

/** What a changed field had before: over the field on hover, and by the mark above it. */
function WasNote(props: { label: string; mark: FieldMark }) {
  const { mark } = props;
  const id = useId();
  return (
    <span class="au-was">
      <button
        type="button"
        class="au-cm"
        aria-label={`${props.label}: what it was`}
        aria-describedby={id}
        // A press gives a button no focus in every browser, and the note stays while it has it.
        onClick={(e) => e.currentTarget.focus()}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.currentTarget.blur();
        }}
      />
      <span class="au-pop" role="tooltip" id={id}>
        {mark.words === undefined ? (
          <>
            <b>Was</b>
            <span class="txt">{mark.was}</span>
            {mark.proposed === undefined ? null : (
              <>
                <b>Proposed</b>
                <span class="txt">{mark.proposed}</span>
              </>
            )}
          </>
        ) : (
          <>
            <b>{mark.on ? "What changes" : "What was proposed"}</b>
            <span class="txt">
              {mark.words.map((part, i) =>
                part.kind === "same" ? (
                  part.text
                ) : part.kind === "ins" ? (
                  <ins key={i}>{part.text}</ins>
                ) : (
                  <del key={i}>{part.text}</del>
                ),
              )}
            </span>
          </>
        )}
      </span>
    </span>
  );
}

export function Seg<T extends string>(props: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset class="ws-seg" aria-label={props.label}>
      {props.options.map(([value, label]) => (
        <button
          type="button"
          key={value}
          data-value={value}
          aria-pressed={props.value === value}
          onClick={() => props.onChange(value)}
        >
          {label}
        </button>
      ))}
    </fieldset>
  );
}

/** The engines a worker of the project, or a manager, can run on; empty until the node said. */
export function useEngines(as: AutomationDraft["as"], project: string): AutomationEngine[] {
  const api = useClient();
  const [list, setList] = useState<AutomationEngine[]>([]);
  useEffect(() => {
    let gone = false;
    const read: Promise<AutomationEngine[]> =
      as === "manager"
        ? api.managerEngines()
        : project === ""
          ? Promise.resolve([])
          : api.workerEngines(project);
    read.then(
      (got) => {
        if (!gone) setList(got);
      },
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [api, as, project]);
  return list;
}

/** The words of the form's foot, when the engine must be told a model. */
export const modelProblem = (
  engines: readonly AutomationEngine[],
  on: ReturnType<typeof runsOnOf>,
): string | undefined =>
  on.model === "" && engines.some((e) => e.name === on.engine && (e.models?.length ?? 0) > 0)
    ? "Choose a model"
    : undefined;

/** The options, with the value in use among them though the engine offers it no more. */
const withKept = (options: PickerOption[], value: string): PickerOption[] =>
  value === "" || options.some((o) => o.value === value)
    ? options
    : [...options, { value, label: value, note: "Not offered now" }];

const FORM = "ws-auform";

// ── the form ────────────────────────────────────────────────────────────────

export function AutomationForm(props: { id: string; data: NodeData }) {
  const { id, data } = props;
  const pre = FORM;
  const api = useClient();
  const fresh = id === "new";
  const known = data.automations?.view.automations.find((a) => a.id === id);
  const [, redraw] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const [refused, setRefused] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sure, setSure] = useState(false);
  const [theirs, setTheirs] = useState<AutomationView | undefined>();
  const foot = useRef<HTMLDivElement>(null);

  if (!forms.has(id)) {
    if (fresh) {
      const draft = blankDraft(data.project ?? "", browserZone());
      forms.set(id, { draft, base: draft });
    } else if (known !== undefined) {
      const draft = draftOfSpec(known, browserZone());
      forms.set(id, { draft, base: draft, rev: known.rev });
    }
  }
  const kept = forms.get(id);
  const dirty = isDirty(id);
  const set = (change: (draft: AutomationDraft) => AutomationDraft) => {
    const now = forms.get(id);
    if (now === undefined) return;
    forms.set(id, { ...now, draft: change(now.draft) });
    setRefused(false);
    setError(undefined);
    redraw((n) => n + 1);
  };

  // An untouched form leaves nothing behind: the next one starts from the automation as it is then.
  useEffect(
    () => () => {
      if (!isDirty(id)) forms.delete(id);
    },
    [id],
  );
  useEffect(() => {
    const onRefused = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== id) return;
      setRefused(true);
      foot.current?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener(REFUSED_EVENT, onRefused);
    return () => window.removeEventListener(REFUSED_EVENT, onRefused);
  }, [id]);
  useEffect(() => {
    if (!dirty) return;
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", stay);
    return () => window.removeEventListener("beforeunload", stay);
  }, [dirty]);

  const d = kept?.draft;
  const engines = useEngines(d?.as ?? "worker", d?.project ?? "");
  if (kept === undefined || d === undefined) {
    return (
      <div class="ws-wbody">
        <p class="ws-faint">
          {data.automations === undefined ? "Loading…" : "This automation is gone."}
        </p>
      </div>
    );
  }

  const ref = refOf(id);
  const leave = () => {
    forms.delete(id);
    goPanel(ref);
  };
  // What is shown is what is saved: a start runs on it whatever the project's settings say later.
  const on = runsOnOf(engines, d);
  const problem =
    draftProblem(d, data.now, fresh ? undefined : kept.base) ?? modelProblem(engines, on);
  const why = saving
    ? "Saving…"
    : !data.live
      ? "No connection"
      : (problem ?? (!fresh && !dirty ? "Nothing changed" : undefined));

  const save = async (rev = kept.rev) => {
    setSaving(true);
    setError(undefined);
    try {
      const spec = specOfDraft({ ...d, ...on });
      const saved =
        rev === undefined
          ? await api.createAutomation(spec, d.enabled)
          : await api.changeAutomation(id, rev, spec);
      await data.refreshAutomations();
      forms.delete(id);
      data.notify(fresh ? (d.enabled ? "Saved and on" : "Saved, off") : "Saved", true);
      goPanel(ref, { kind: "automation", id: saved.id });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const now = await api.automation(id).catch(() => undefined);
        if (now !== undefined) setTheirs(now.automation);
        else setError(messageOf(e));
      } else setError(messageOf(e));
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (!sure) {
      setSure(true);
      return;
    }
    setSaving(true);
    try {
      await api.deleteAutomation(id);
      await data.refreshAutomations();
      forms.delete(id);
      data.notify("Deleted", true);
      // The automation's own panel is under the form: both go.
      goPanel(ref);
      goPanel({ kind: "automation", id });
    } catch (e) {
      setError(messageOf(e));
      setSure(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div class="ws-wbody au-form" id={pre} data-automation={id}>
        {fresh ? (
          <div class="au-title">
            <h2>New automation</h2>
            <span class="au-onoff">
              {d.enabled ? "On after saving" : "Off after saving"}
              <Switch
                id={`${pre}-on`}
                label="Turn on when saved"
                checked={d.enabled}
                onChange={(enabled) => set((old) => ({ ...old, enabled }))}
              />
            </span>
          </div>
        ) : null}
        {theirs === undefined ? null : (
          <div class="au-notice" id={`${pre}-conflict`}>
            <b>Changed since you opened it</b>
            <p>By {theirs.changed_by}. Take that version, or save yours over it.</p>
            <div class="au-acts">
              <button
                type="button"
                class="ws-btn"
                onClick={() => {
                  const draft = draftOfSpec(theirs, browserZone());
                  forms.set(id, { draft, base: draft, rev: theirs.rev });
                  setTheirs(undefined);
                }}
              >
                Take the new version
              </button>
              <button
                type="button"
                class="ws-btn"
                disabled={saving || problem !== undefined}
                onClick={() => {
                  setTheirs(undefined);
                  void save(theirs.rev);
                }}
              >
                Save mine
              </button>
            </div>
          </div>
        )}
        <FormFields draft={d} data={data} engines={engines} set={set} />
        {d.as === "worker" &&
        data.automations?.view.no_sandbox === true &&
        (fresh ? d.enabled : known?.enabled) ? (
          <p class="au-warn" id={`${pre}-nosandbox`}>
            Agents of this node run in no sandbox: this one can change anything you can.
          </p>
        ) : null}
        {fresh ? null : (
          <div class="au-danger">
            <button
              type="button"
              class="ws-btn danger"
              id={`${pre}-delete`}
              disabled={saving || !data.live}
              onBlur={() => setSure(false)}
              onClick={() => void remove()}
            >
              {sure ? "Delete for good?" : "Delete automation"}
            </button>
          </div>
        )}
      </div>
      <div class="au-foot" ref={foot}>
        <span
          class={`au-why${error !== undefined || refused ? " ws-bad" : ""}`}
          id={`${pre}-why`}
          role="status"
        >
          {error ?? (refused ? "Save or discard the changes first" : why)}
        </span>
        <button type="button" class="ws-btn" id={`${pre}-cancel`} disabled={saving} onClick={leave}>
          {dirty ? "Discard" : "Cancel"}
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id={`${pre}-save`}
          disabled={why !== undefined}
          onClick={() => void save()}
        >
          Save
        </button>
      </div>
    </>
  );
}

/** The fields of an automation, the same in every form of it. `marks`: what a proposal changes in each. */
export function FormFields(props: {
  draft: AutomationDraft;
  data: NodeData;
  engines: readonly AutomationEngine[];
  set: (change: (draft: AutomationDraft) => AutomationDraft) => void;
  marks?: (key: DraftField) => FieldMark | undefined;
  /** What the ids of its fields begin with: two forms can be open at once. */
  pre?: string;
}) {
  const { draft: d, data, engines, pre = FORM } = props;
  const set = (change: Partial<AutomationDraft>) => props.set((old) => ({ ...old, ...change }));
  const mark = (key: DraftField): { mark?: FieldMark } => {
    const found = props.marks?.(key);
    return found === undefined ? {} : { mark: found };
  };
  // Unfolded for what it hides: a change must be seen before it is accepted.
  const folded = mark("missed").mark !== undefined || mark("pauseAfter").mark !== undefined;
  const on = runsOnOf(engines, d);
  const skills = useSkills(
    d.as === "manager" ? { kind: "manager" } : { kind: "worker", project: d.project },
  ).filter((s) => s.with_person === undefined);
  const zones = useMemo(() => zonesOf(d.zone).map((z) => ({ value: z, label: z })), [d.zone]);
  const engine = engines.find((e) => e.name === on.engine);
  const models: readonly ModelChoice[] = engine?.models ?? [];
  const efforts = models.find((m) => m.id === on.model)?.efforts ?? [];
  const skill = skills.find((s) => s.agent_name === d.skill);
  const coming = comingOf(d, data.now);
  const projects = data.projects.map((p) => ({ value: p.id, label: p.id }));
  const text = (key: keyof AutomationDraft) => ({
    value: d[key] as string,
    onInput: (e: Event) =>
      set({ [key]: (e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value }),
  });
  return (
    <>
      <Field label="Name" {...mark("name")} id={`${pre}-name`}>
        <input id={`${pre}-name`} maxLength={80} autoComplete="off" {...text("name")} />
      </Field>

      <section class="au-box">
        <h3>When</h3>
        <Field label="Repeat" {...mark("repeat")}>
          <Seg
            label="Repeat"
            value={d.repeat}
            options={[
              ["hourly", "Hourly"],
              ["daily", "Daily"],
              ["weekly", "Weekly"],
              ["once", "Once"],
            ]}
            onChange={(repeat) => set({ repeat })}
          />
        </Field>
        {d.repeat === "weekly" ? (
          <Field label="On days" {...mark("days")}>
            <fieldset class="au-days" aria-label="On days">
              {WEEKDAYS.map((day) => {
                const on = d.days.includes(day);
                return (
                  <button
                    type="button"
                    key={day}
                    class="au-chip"
                    data-day={day}
                    aria-pressed={on}
                    onClick={() =>
                      set({ days: on ? d.days.filter((x) => x !== day) : [...d.days, day] })
                    }
                  >
                    {DAY_WORDS[day]}
                  </button>
                );
              })}
            </fieldset>
          </Field>
        ) : null}
        {d.repeat === "hourly" ? null : (
          <div class="au-two">
            {d.repeat === "once" ? (
              <Field label="Date" {...mark("date")} id={`${pre}-date`}>
                <input id={`${pre}-date`} type="date" {...text("date")} />
              </Field>
            ) : null}
            <Field label="Time" {...mark("time")} id={`${pre}-time`}>
              <input id={`${pre}-time`} type="time" {...text("time")} />
            </Field>
          </div>
        )}
        <Field label="Time zone" {...mark("zone")}>
          <Picker
            id={`${pre}-zone`}
            label="Time zone"
            value={d.zone}
            options={zones}
            search="Search"
            onChange={(zone) => set({ zone })}
          />
        </Field>
        {coming.length > 0 ? (
          <p class="au-coming" id={`${pre}-coming`}>
            <b>{momentWords(coming[0] as number, d.zone, data.now)}</b>
            {coming.length > 1
              ? `, then ${coming
                  .slice(1)
                  .map((ms) => momentWords(ms, d.zone, data.now))
                  .join("; ")}`
              : ""}
            {zoneNote(d.zone)}
          </p>
        ) : null}
        {d.others.length > 0 ? (
          <p class="ws-faint">Also starts: {otherWords(d.others).join("; ")}. Kept as it is.</p>
        ) : null}
      </section>

      <section class="au-box">
        <h3>What</h3>
        <Field label="Start a" {...mark("kind")}>
          <Seg
            label="Start a"
            value={d.kind}
            options={[
              ["skill", "Skill"],
              ["prompt", "Prompt"],
            ]}
            onChange={(kind) => set({ kind })}
          />
        </Field>
        {d.kind === "skill" ? (
          <>
            <Field label="Skill" {...mark("skill")}>
              <Picker
                id={`${pre}-skill`}
                label="Skill"
                value={d.skill === "" ? undefined : d.skill}
                placeholder={skills.length === 0 ? "No skills" : "Choose"}
                options={withKept(
                  skills.map((s) => ({
                    value: s.agent_name,
                    label: `/${s.agent_name}`,
                    note: s.description,
                  })),
                  d.skill,
                )}
                search="Search"
                onChange={(name) => set({ skill: name })}
              />
            </Field>
            <Field
              label="Arguments"
              {...mark("arguments")}
              id={`${pre}-args`}
              tip="Sent to the skill after its name, as you would type it."
            >
              <input
                id={`${pre}-args`}
                autoComplete="off"
                placeholder={skill?.args ?? ""}
                {...text("arguments")}
              />
            </Field>
          </>
        ) : (
          <Field label="Prompt" {...mark("prompt")} id={`${pre}-prompt`}>
            <textarea
              id={`${pre}-prompt`}
              rows={6}
              placeholder="What to do, what counts as nothing to do, what to leave behind"
              {...text("prompt")}
            />
          </Field>
        )}
      </section>

      <section class="au-box">
        <h3>Who</h3>
        <Field label="Session" {...mark("as")}>
          <Seg
            label="Session"
            value={d.as}
            options={[
              ["worker", "Worker"],
              ["manager", "Manager"],
            ]}
            onChange={(as) =>
              // Each has skills and engines of its own.
              set({
                as,
                skill: "",
                engine: "",
                model: "",
                effort: "",
                ...(as === "worker" && d.project === "" ? { project: data.project ?? "" } : {}),
              })
            }
          />
        </Field>
        <Field
          label="Project"
          {...mark("project")}
          {...(d.as === "manager"
            ? {
                tip: "It reads, keeps tasks and makes proposals. It starts, stops and decides nothing.",
              }
            : { tip: "It works in a folder of its own, on a branch of its own." })}
        >
          <Picker
            id={`${pre}-project`}
            label="Project"
            value={d.project}
            options={[
              ...(d.as === "manager" ? [{ value: "", label: "All projects" }] : []),
              ...withKept(projects, d.project),
            ]}
            onChange={(project) => {
              props.set(({ uuid: _uuid, ...rest }) => ({
                ...rest,
                project,
                ...(rest.as === "worker" ? { skill: "" } : {}),
              }));
            }}
          />
        </Field>
        <div class="au-three">
          <Field label="Engine" {...mark("engine")}>
            <Picker
              id={`${pre}-engine`}
              label="Engine"
              value={on.engine}
              placeholder="Loading…"
              options={withKept(
                engines
                  .filter((e) => (AUTOMATION_ENGINES as readonly string[]).includes(e.name))
                  .map((e) => ({
                    value: e.name,
                    label: e.name,
                    ...(e.ready === false && e.why !== undefined ? { note: e.why } : {}),
                  })),
                on.engine,
              )}
              onChange={(name) => set({ engine: name, model: "", effort: "" })}
            />
          </Field>
          {models.length > 0 || on.model !== "" ? (
            <Field label="Model" {...mark("model")}>
              <Picker
                id={`${pre}-model`}
                label="Model"
                value={on.model}
                placeholder="Choose a model"
                options={withKept(
                  models.map((m) => ({ value: m.id, label: m.label ?? m.id })),
                  on.model,
                )}
                {...(models.length > 12 ? { search: "Search" } : {})}
                onChange={(model) => set({ engine: on.engine, model, effort: "" })}
              />
            </Field>
          ) : null}
          {efforts.length > 0 || on.effort !== "" ? (
            <Field label="Effort" {...mark("effort")}>
              <Picker
                id={`${pre}-effort`}
                label="Effort"
                value={on.effort}
                options={withKept(
                  efforts.map((e) => ({ value: e as string, label: effortLabel(e) })),
                  on.effort,
                )}
                onChange={(effort) => set({ ...on, effort })}
              />
            </Field>
          ) : null}
        </div>
        {engine?.ready === false && engine.why !== undefined ? (
          <p class="au-warn">{engine.why}</p>
        ) : null}
      </section>

      <section class="au-box">
        <h3>Limits</h3>
        <div class="au-two">
          <Field
            label="Budget per start, $"
            {...mark("budgetStart")}
            id={`${pre}-budget`}
            tip="Checked after each turn of the agent, so a start can pass it by one turn."
          >
            <input id={`${pre}-budget`} inputMode="decimal" {...text("budgetStart")} />
          </Field>
          <Field
            label="Budget per day, $"
            {...mark("budgetDay")}
            id={`${pre}-day`}
            tip="Once it is spent nothing more starts that day."
          >
            <input id={`${pre}-day`} inputMode="decimal" {...text("budgetDay")} />
          </Field>
        </div>
        {engine?.name === "codex" ? (
          <p class="au-warn">
            codex tells no cost: a budget in dollars cannot stop it, only the time limit.
          </p>
        ) : null}
        <Field label="If the last one is still going" {...mark("overlap")}>
          <Seg
            label="If the last one is still going"
            value={d.overlap}
            options={[
              ["wait", "Wait for it"],
              ["fail", "Fail"],
            ]}
            onChange={(overlap) => set({ overlap })}
          />
        </Field>
        <Field label="Time limit, minutes" {...mark("minutes")} id={`${pre}-minutes`}>
          <input id={`${pre}-minutes`} inputMode="numeric" {...text("minutes")} />
        </Field>
        <details open={folded}>
          <summary>More settings</summary>
          <Field
            label="If the node was off"
            {...mark("missed")}
            tip="A start missed by more than 24 hours is always skipped."
          >
            <Seg
              label="If the node was off"
              value={d.missed}
              options={[
                ["start", "Start once when it is back"],
                ["skip", "Skip"],
              ]}
              onChange={(missed) => set({ missed })}
            />
          </Field>
          <Field label="Pause after failures in a row" {...mark("pauseAfter")} id={`${pre}-pause`}>
            <input id={`${pre}-pause`} inputMode="numeric" {...text("pauseAfter")} />
          </Field>
        </details>
      </section>
    </>
  );
}
