/** @jsxImportSource preact */
/**
 * One control for a setting of the catalog (TASK-9W9E): the window draws it from the setting's `control`, so a
 * settings section and a card of a proposal show a value the same way, with the shared controls of `docs/ui.md`.
 */
import type { SettingControl as Control, SettingValue } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";
import { Switch } from "./ui";

export interface SettingControlProps {
  id: string;
  label: string;
  control: Control;
  value: SettingValue;
  optional?: boolean;
  disabled?: boolean;
  /** Values the node does not allow now, and why (a sandbox mode outside `available`): locked, the reason behind (i). */
  unavailable?: { values: readonly unknown[]; why: string };
  onChange(value: SettingValue): void;
}

/** What the chosen value of a choice does not do (its option's `caveat`), shown with the control while it is chosen. */
export function choiceCaveat(control: Control, value: SettingValue): string | undefined {
  if (control.kind !== "choice") return undefined;
  return control.options.find((o) => o.value === value)?.caveat;
}

const asText = (value: SettingValue): string =>
  value === null || value === undefined ? "" : String(value);

export function SettingControl(props: SettingControlProps) {
  const { control } = props;
  switch (control.kind) {
    case "switch":
      return (
        <Switch
          id={props.id}
          label={props.label}
          checked={props.value === true}
          {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
          onChange={(on) => props.onChange(on)}
        />
      );
    case "choice":
      return control.as === "seg" ? (
        <fieldset class="ws-seg" id={props.id} aria-label={props.label} disabled={props.disabled}>
          {control.options.map((o) => {
            const locked = props.unavailable?.values.includes(o.value) === true;
            return (
              <button
                key={o.value}
                type="button"
                data-value={o.value}
                aria-pressed={props.value === o.value}
                title={locked ? undefined : (o.note ?? o.label)}
                disabled={locked}
                class={locked ? "ws-seg-locked" : undefined}
                onClick={() => props.onChange(o.value)}
              >
                {locked ? "🔒 " : ""}
                {o.label}
                {locked ? <InfoTip tip={`${o.label} is ${props.unavailable?.why ?? ""}`} /> : null}
              </button>
            );
          })}
        </fieldset>
      ) : (
        <Picker
          id={props.id}
          label={props.label}
          value={typeof props.value === "string" ? props.value : undefined}
          options={control.options.map((o) => ({
            value: o.value,
            label: o.label,
            ...(o.note === undefined ? {} : { note: o.note }),
          }))}
          {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
          onChange={(value) => props.onChange(value)}
        />
      );
    case "number":
      return <NumberField {...props} control={control} />;
    case "text":
      return <TextField {...props} control={control} />;
    case "paths":
      return <PathsField {...props} control={control} />;
    default:
      return null;
  }
}

/**
 * A number typed: kept as typed while it is not one yet, given back as a number, or `null` when emptied. What was
 * typed is shown as long as the value is the one it gave: an effect that copied the value into the text would run
 * after the next key on a slow machine and put the old number back under it.
 */
function NumberField(
  props: SettingControlProps & { control: Extract<Control, { kind: "number" }> },
) {
  const [typed, setTyped] = useState<{ text: string; value: SettingValue } | undefined>(undefined);
  const text =
    typed !== undefined && typed.value === props.value ? typed.text : asText(props.value);
  return (
    <input
      id={props.id}
      class="ws-ap-input ws-set-short"
      inputMode="numeric"
      aria-label={props.label}
      placeholder={props.control.empty ?? ""}
      value={text}
      disabled={props.disabled}
      {...PLAIN_TEXT}
      onInput={(e) => {
        const next = (e.target as HTMLInputElement).value.trim();
        const value = next === "" ? null : /^-?\d+$/.test(next) ? Number(next) : props.value;
        setTyped({ text: next, value });
        if (value !== props.value) props.onChange(value);
      }}
    />
  );
}

function TextField(props: SettingControlProps & { control: Extract<Control, { kind: "text" }> }) {
  const common = {
    id: props.id,
    "aria-label": props.label,
    placeholder: props.control.empty ?? "",
    value: asText(props.value),
    disabled: props.disabled,
    onInput: (e: Event) => {
      const typed = (e.target as HTMLInputElement | HTMLTextAreaElement).value;
      props.onChange(typed.trim() === "" && props.optional ? null : typed);
    },
  };
  return props.control.multiline ? (
    <textarea class="ws-ap-input ws-set-area" rows={4} {...common} />
  ) : (
    <input class="ws-ap-input" {...common} {...PLAIN_TEXT} />
  );
}

/** A value as a line of text: what a card shows for "was" and in its summary. */
export function settingValueText(control: Control, value: unknown): string {
  if (value === null || value === undefined || value === "") {
    return control.kind === "number" || control.kind === "text" ? (control.empty ?? "—") : "—";
  }
  if (control.kind === "switch") return value === true ? "On" : "Off";
  if (control.kind === "choice") {
    return control.options.find((o) => o.value === value)?.label ?? String(value);
  }
  return String(value);
}

/**
 * A list of folders (TASK-8K3T: the sandbox's shared folders): one row each with its ×, and a field that adds one on
 * Enter or with its button. A folder is absolute or under `~/`; the node checks it again when the form is saved.
 */
function PathsField(props: SettingControlProps & { control: Extract<Control, { kind: "paths" }> }) {
  const list = Array.isArray(props.value) ? props.value : [];
  const [typed, setTyped] = useState("");
  const add = () => {
    const path = typed.trim();
    if (path === "" || list.includes(path)) return;
    props.onChange([...list, path]);
    setTyped("");
  };
  const bad =
    typed.trim() !== "" && !typed.trim().startsWith("/") && !typed.trim().startsWith("~/");
  return (
    <div class="ws-set-paths" id={props.id}>
      {list.length === 0 ? <span class="ws-faint">{props.control.empty ?? "None"}</span> : null}
      {list.map((path) => (
        <div class="ws-set-path" key={path}>
          <span class="ws-mono">{path}</span>
          <button
            type="button"
            class="ws-btn quiet"
            aria-label={`Remove ${path}`}
            disabled={props.disabled}
            onClick={() => {
              const next = list.filter((p) => p !== path);
              props.onChange(next.length === 0 && props.optional ? null : next);
            }}
          >
            ×
          </button>
        </div>
      ))}
      <div class="ws-set-path">
        <input
          class="ws-ap-input"
          placeholder="~/caches/gradle"
          aria-label={`Add to ${props.label}`}
          value={typed}
          disabled={props.disabled}
          {...PLAIN_TEXT}
          onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (!bad) add();
            }
          }}
        />
        <button
          type="button"
          class="ws-btn quiet"
          disabled={props.disabled || typed.trim() === "" || bad}
          title={bad ? "A folder is absolute or starts with ~/" : ""}
          onClick={add}
        >
          Add
        </button>
      </div>
      {bad ? <span class="ws-bad">A folder is absolute or starts with ~/.</span> : null}
    </div>
  );
}
