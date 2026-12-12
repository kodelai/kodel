/** @jsxImportSource preact */
/**
 * One control for a setting of the catalog (TASK-9W9E): the window draws it from the setting's `control`, so a
 * settings section and a card of a proposal show a value the same way, with the shared controls of `docs/ui.md`.
 */
import type { SettingControl as Control, SettingValue } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { Switch } from "./ui";

export interface SettingControlProps {
  id: string;
  label: string;
  control: Control;
  value: SettingValue;
  optional?: boolean;
  disabled?: boolean;
  onChange(value: SettingValue): void;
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
          {control.options.map((o) => (
            <button
              key={o.value}
              type="button"
              data-value={o.value}
              aria-pressed={props.value === o.value}
              title={o.note ?? o.label}
              onClick={() => props.onChange(o.value)}
            >
              {o.label}
            </button>
          ))}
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
    default:
      return null;
  }
}

/** A number typed: kept as typed while it is not one yet, given back as a number, or `null` when emptied. */
function NumberField(
  props: SettingControlProps & { control: Extract<Control, { kind: "number" }> },
) {
  const [text, setText] = useState(asText(props.value));
  useEffect(() => setText(asText(props.value)), [props.value]);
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
        const typed = (e.target as HTMLInputElement).value.trim();
        setText(typed);
        if (typed === "") props.onChange(null);
        else if (/^-?\d+$/.test(typed)) props.onChange(Number(typed));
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
