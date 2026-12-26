/**
 * A number typed faster than the page draws (packages/ui/src/setting-control.tsx): the value before the last key
 * never comes back under the next one. Cleared and typed again at once, "65" became "653" and the form refused it.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { expect, test } from "bun:test";
import type { SettingValue } from "@kodel-ai/node-client";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { SettingControl } from "../../../packages/ui/src/setting-control.tsx";

/** The renders the last event asked for, and nothing that waits for a frame. */
const rendered = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

test("a number field keeps what is typed when the keys come faster than the frames", async () => {
  const given: SettingValue[] = [];
  let show: (value: SettingValue) => void = () => undefined;
  function Form() {
    const [value, setValue] = useState<SettingValue>(null);
    show = setValue;
    return h(SettingControl, {
      id: "max",
      label: "At work at once",
      control: { kind: "number", min: 1, max: 64 },
      value,
      onChange: (next: SettingValue) => {
        given.push(next);
        setValue(next);
      },
    });
  }
  const root = body as unknown as Element;
  render(h(Form, null), root);
  const field = body.find("#max") as MiniElement & { value: string };
  // The field's own text, as a browser keeps it: a render writes it, and a key changes it.
  Object.defineProperty(field, "value", {
    get: () => field.getAttribute("value") ?? "",
    set: (text: string) => field.setAttribute("value", text),
  });
  const type = async (text: string) => {
    field.value = text;
    field.fire("input");
    await rendered();
    return field.value;
  };
  expect(await type("65")).toBe("65");
  expect(await type("")).toBe("");
  expect(await type(`${field.value}3`)).toBe("3");
  expect(given).toEqual([65, null, 3]);
  // Not a number yet: it stays as typed, and the value stays.
  expect(await type("3x")).toBe("3x");
  expect(given).toHaveLength(3);
  // The value changed elsewhere (saved, discarded, read again): it is shown.
  show(7);
  await rendered();
  expect(field.value).toBe("7");
  render(null, root);
});
