/** @jsxImportSource preact */
/**
 * A section of the settings drawn from the catalog (TASK-9W9E, `docs/settings.md`): its settings as the node reads
 * them, a control each, one Save for the form. The change is sent with what the window showed, so a value changed
 * elsewhere since is named, not overwritten.
 */
import { ApiError, type SettingValueView } from "@kodel-ai/node-client";
import { settingWidens } from "@kodel-ai/pipeline-core/settings";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { choiceCaveat, SettingControl } from "./setting-control";
import {
  changesOf,
  type FormDraft,
  fieldId,
  formProblem,
  rowShown,
  shownValue,
  sourceWords,
} from "./settings-form-model";
import { InfoTip, SectionHead } from "./settings-frame";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SettingsForm(props: {
  scope: "node" | "project";
  project?: string;
  section: string;
  title: string;
  lead: string;
}) {
  const api = useClient();
  const [views, setViews] = useState<SettingValueView[] | undefined>(undefined);
  const [draft, setDraft] = useState<FormDraft>({});
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [interrupted, setInterrupted] = useState<string[] | undefined>(undefined);

  const read = async () => {
    try {
      const answer = await api.settings({
        scope: props.scope,
        ...(props.project === undefined ? {} : { project: props.project }),
        section: props.section,
      });
      setViews(answer.settings.filter((v) => v.kind === "value"));
      setInterrupted(answer.interrupted?.settings);
      setError(undefined);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  useEffect(() => {
    setViews(undefined);
    setDraft({});
    setSaved(false);
    void read();
  }, [props.scope, props.project, props.section]);

  const changes = views === undefined ? [] : changesOf(views, draft);
  const problem = views === undefined ? undefined : formProblem(views, draft);
  const save = async () => {
    setBusy(true);
    try {
      await api.changeSettings({
        scope: props.scope,
        ...(props.project === undefined ? {} : { project: props.project }),
        values: changes,
      });
      setDraft({});
      setSaved(true);
      await read();
    } catch (e) {
      if (e instanceof ApiError && e.code === "settings_changed") {
        const changed = (e.data.changed as { setting: string }[] | undefined) ?? [];
        const labels = changed.map(
          (c) => views?.find((v) => v.id === c.setting)?.label ?? c.setting,
        );
        setError(
          `Changed elsewhere since you opened it: ${labels.join(", ")}. The values now are shown; change them again.`,
        );
        setDraft({});
        await read();
      } else {
        setError(messageOf(e));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      id={`ws-set-${props.section}`}
      data-settings-form={props.section}
      onSubmit={(e) => {
        e.preventDefault();
        if (changes.length > 0 && problem === undefined && !busy) void save();
      }}
    >
      <SectionHead title={props.title} lead={props.lead}>
        <span class="ws-faint" id="ws-set-saved">
          {saved && changes.length === 0 ? "Saved." : changes.length > 0 ? "Not saved yet" : ""}
        </span>
        <button
          type="submit"
          class="ws-btn primary"
          id="ws-set-save"
          disabled={changes.length === 0 || problem !== undefined || busy}
          title={changes.length === 0 ? "Nothing changed" : (problem ?? "")}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </SectionHead>
      {interrupted !== undefined ? (
        <p class="ws-bad ws-set-note">
          A change of settings stopped halfway ({interrupted.join(", ")}): check these values and
          save them again.
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad ws-set-note">{error}</p> : null}
      {views === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the settings…</p>
        ) : null
      ) : (
        <section class="ws-set-sec">
          {views.map((view) => {
            if (!rowShown(view, views, draft)) return null;
            const value = shownValue(view, draft);
            const from = sourceWords(view);
            const caveat = choiceCaveat(view.control, value);
            return (
              <div class="ws-srow" key={view.id} data-setting={view.id}>
                <div class="ws-srow-name">
                  <span>{view.label}</span>
                  <InfoTip tip={view.help} />
                </div>
                <div class="ws-srow-val">
                  <SettingControl
                    id={fieldId(view.id)}
                    label={view.label}
                    control={view.control}
                    value={value}
                    {...(view.optional ? { optional: true } : {})}
                    {...(view.unavailable === undefined ? {} : { unavailable: view.unavailable })}
                    disabled={busy}
                    onChange={(next) => {
                      setSaved(false);
                      setDraft({ ...draft, [view.id]: next });
                    }}
                  />
                  {from === undefined || Object.hasOwn(draft, view.id) ? null : (
                    <span class="ws-src">{from}</span>
                  )}
                  {caveat !== undefined ? (
                    <span class="uc-warn" data-caveat>
                      {caveat}
                    </span>
                  ) : null}
                  {view.hint !== undefined ? (
                    <span class={`uc-hint${view.hint.ok ? "" : " bad"}`}>{view.hint.text}</span>
                  ) : null}
                  {view.warning !== undefined &&
                  Object.hasOwn(draft, view.id) &&
                  (view.widens !== true ||
                    settingWidens(
                      {
                        widens: true,
                        ...(view.widens_with === undefined ? {} : { widensWith: view.widens_with }),
                      },
                      draft[view.id],
                    )) ? (
                    <span class="uc-warn">{view.warning}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
          {problem !== undefined && changes.length > 0 ? (
            <p class="ws-bad ws-set-note" id="ws-set-problem">
              {problem}
            </p>
          ) : null}
        </section>
      )}
    </form>
  );
}
