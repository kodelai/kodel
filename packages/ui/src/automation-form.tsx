/** @jsxImportSource preact */
/**
 * The form of an automation, the same for a new one and a change. What is typed is kept while the page lives: a panel
 * that is drawn again finds it, and a form with changes is not closed under them.
 */
import {
  ApiError,
  type AutomationView,
  type ManagerEngine,
  type WorkerEngine,
} from "@kodel-ai/node-client";
import type { ModelChoice } from "@kodel-ai/pipeline-core";
import { AUTOMATION_ENGINES, WEEKDAYS } from "@kodel-ai/pipeline-core/automations";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { messageOf } from "./automation-parts";
import {
  AUTOMATION_PANEL_EVENT,
  type AutomationDraft,
  type AutomationPanelDetail,
  blankDraft,
  browserZone,
  comingOf,
  draftOfSpec,
  draftProblem,
  momentWords,
  otherWords,
  sameDraft,
  specOfDraft,
  zoneNote,
  zonesOf,
} from "./automations-model";
import { useClient } from "./context";
import { effortsOf } from "./manager-choice";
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
  children: ComponentChildren;
}) {
  return (
    <div class="au-f">
      <span class="au-lab">
        {props.id === undefined ? props.label : <label for={props.id}>{props.label}</label>}
        {props.tip === undefined ? null : <InfoTip tip={props.tip} />}
      </span>
      {props.children}
    </div>
  );
}

function Seg<T extends string>(props: {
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

type Engine = Pick<WorkerEngine & ManagerEngine, "name" | "default" | "models"> & {
  ready?: boolean;
  why?: string;
};

function useEngines(as: AutomationDraft["as"], project: string): Engine[] {
  const api = useClient();
  const [list, setList] = useState<Engine[]>([]);
  useEffect(() => {
    let gone = false;
    const read: Promise<Engine[]> =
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

/** The options, with the value in use among them though the engine offers it no more. */
const withKept = (options: PickerOption[], value: string): PickerOption[] =>
  value === "" || options.some((o) => o.value === value)
    ? options
    : [...options, { value, label: value, note: "Not offered now" }];

const DAY = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// ── the form ────────────────────────────────────────────────────────────────

export function AutomationForm(props: { id: string; data: NodeData }) {
  const { id, data } = props;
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
  const set = (change: Partial<AutomationDraft>) => {
    const now = forms.get(id);
    if (now === undefined) return;
    forms.set(id, { ...now, draft: { ...now.draft, ...change } });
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
  const skills = useSkills(
    d === undefined
      ? undefined
      : d.as === "manager"
        ? { kind: "manager" }
        : { kind: "worker", project: d.project },
  );
  const zones = useMemo(
    () => zonesOf(d?.zone ?? "UTC").map((z) => ({ value: z, label: z })),
    [d?.zone],
  );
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
  const problem = draftProblem(d, data.now, fresh ? undefined : kept.base);
  const why = saving
    ? "Saving…"
    : !data.live
      ? "No connection"
      : (problem ?? (!fresh && !dirty ? "Nothing changed" : undefined));

  const save = async (rev = kept.rev) => {
    setSaving(true);
    setError(undefined);
    try {
      const spec = specOfDraft(d);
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

  const usual = engines.find((e) => e.default === true);
  const engine = d.engine === "" ? usual : engines.find((e) => e.name === d.engine);
  const models: readonly ModelChoice[] = engine?.models ?? [];
  const efforts = effortsOf(
    engine === undefined ? undefined : { ...engine, ready: engine.ready ?? true },
    d.model === "" ? undefined : d.model,
  );
  const skill = skills.find((s) => s.agent_name === d.skill);
  const coming = comingOf(d, data.now);
  const projects = data.projects.map((p) => ({ value: p.id, label: p.id }));
  const text = (key: keyof AutomationDraft) => ({
    value: d[key] as string,
    onInput: (e: Event) =>
      set({ [key]: (e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value }),
  });
  const pre = "ws-auform";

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
                onChange={(enabled) => set({ enabled })}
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
        <Field label="Name" id={`${pre}-name`}>
          <input id={`${pre}-name`} maxLength={80} autoComplete="off" {...text("name")} />
        </Field>

        <section class="au-box">
          <h3>When</h3>
          <Field label="Repeat">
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
            <Field label="On days">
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
                      {DAY[day]}
                    </button>
                  );
                })}
              </fieldset>
            </Field>
          ) : null}
          {d.repeat === "hourly" ? null : (
            <div class="au-two">
              {d.repeat === "once" ? (
                <Field label="Date" id={`${pre}-date`}>
                  <input id={`${pre}-date`} type="date" {...text("date")} />
                </Field>
              ) : null}
              <Field label="Time" id={`${pre}-time`}>
                <input id={`${pre}-time`} type="time" {...text("time")} />
              </Field>
            </div>
          )}
          <Field label="Time zone">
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
          <Field label="Start a">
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
              <Field label="Skill">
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
            <Field label="Prompt" id={`${pre}-prompt`}>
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
          <Field label="Session">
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
            label={d.as === "manager" ? "Looks after" : "Project"}
            {...(d.as === "manager"
              ? {
                  tip: "It reads, keeps tasks and makes proposals. It starts, stops and decides nothing.",
                }
              : { tip: "It works in a folder of its own, on a branch of its own." })}
          >
            <Picker
              id={`${pre}-project`}
              label={d.as === "manager" ? "Looks after" : "Project"}
              value={d.project}
              options={[
                ...(d.as === "manager" ? [{ value: "", label: "All projects" }] : []),
                ...withKept(projects, d.project),
              ]}
              onChange={(project) => {
                const { uuid: _uuid, ...rest } = d;
                forms.set(id, { ...kept, draft: rest });
                set({ project, ...(d.as === "worker" ? { skill: "" } : {}) });
              }}
            />
          </Field>
          <div class="au-three">
            <Field
              label="Engine"
              tip={`Default: what the ${d.as === "manager" ? "node's manager" : "project"} uses${
                usual === undefined ? "" : `, now ${usual.name}`
              }.`}
            >
              <Picker
                id={`${pre}-engine`}
                label="Engine"
                value={d.engine}
                options={withKept(
                  [
                    { value: "", label: "Default" },
                    ...engines
                      .filter((e) => (AUTOMATION_ENGINES as readonly string[]).includes(e.name))
                      .map((e) => ({
                        value: e.name,
                        label: e.name,
                        ...(e.ready === false && e.why !== undefined ? { note: e.why } : {}),
                      })),
                  ],
                  d.engine,
                )}
                onChange={(name) => set({ engine: name, model: "", effort: "" })}
              />
            </Field>
            <Field label="Model">
              <Picker
                id={`${pre}-model`}
                label="Model"
                value={d.model}
                options={withKept(
                  [
                    { value: "", label: "Default" },
                    ...models.map((m) => ({ value: m.id, label: m.label ?? m.id })),
                  ],
                  d.model,
                )}
                {...(models.length > 12 ? { search: "Search" } : {})}
                onChange={(model) =>
                  // A model belongs to an engine: picking one under Default names it.
                  set({
                    model,
                    effort: "",
                    engine: d.engine === "" && model !== "" ? (usual?.name ?? "") : d.engine,
                  })
                }
              />
            </Field>
            {efforts.length > 0 || d.effort !== "" ? (
              <Field label="Effort">
                <Picker
                  id={`${pre}-effort`}
                  label="Effort"
                  value={d.effort}
                  options={withKept(
                    [
                      { value: "", label: "Default" },
                      ...efforts.map((e) => ({ value: e as string, label: effortLabel(e) })),
                    ],
                    d.effort,
                  )}
                  onChange={(effort) =>
                    set({
                      effort,
                      engine: d.engine === "" && effort !== "" ? (usual?.name ?? "") : d.engine,
                    })
                  }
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
              id={`${pre}-budget`}
              tip="Checked after each turn of the agent, so a start can pass it by one turn."
            >
              <input id={`${pre}-budget`} inputMode="decimal" {...text("budgetStart")} />
            </Field>
            <Field
              label="Budget per day, $"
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
          <Field label="If the last one is still going">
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
          <Field label="Time limit, minutes" id={`${pre}-minutes`}>
            <input id={`${pre}-minutes`} inputMode="numeric" {...text("minutes")} />
          </Field>
          <details>
            <summary>More settings</summary>
            <Field
              label="If the node was off"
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
            <Field label="Pause after failures in a row" id={`${pre}-pause`}>
              <input id={`${pre}-pause`} inputMode="numeric" {...text("pauseAfter")} />
            </Field>
          </details>
        </section>
        {data.automations?.view.no_sandbox === true && (fresh ? d.enabled : known?.enabled) ? (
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
