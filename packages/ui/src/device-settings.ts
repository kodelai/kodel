/**
 * The settings of this device that a manager may propose (TASK-9W9E): the window reads and applies them itself; the
 * node never sees them. Each one maps to what the window already keeps.
 */
import type { SettingValue } from "@kodel-ai/node-client";
import { readPrefs, writePrefs } from "./voice-settings-model";
import { readWorkKeepDays, writeWorkKeepDays } from "./work-settings";

interface DeviceSetting {
  read(): SettingValue;
  write(value: SettingValue): void;
}

const DEVICE: Readonly<Record<string, DeviceSetting>> = {
  // The catalog's value is "show the button"; the window keeps whether it is hidden.
  "app.voice.button": {
    read: () => !readPrefs().hidden,
    write: (value) => {
      writePrefs({ hidden: value !== true });
    },
  },
  "app.work.keep_days": {
    read: () => readWorkKeepDays(),
    write: (value) => {
      if (typeof value === "number") writeWorkKeepDays(value);
    },
  },
};

/** What a setting of this device is now; `null` for one this window does not keep. */
export const readDeviceSetting = (id: string): SettingValue => DEVICE[id]?.read() ?? null;

/** Apply a setting of this device; one this window does not keep is passed over. */
export function writeDeviceSetting(id: string, value: SettingValue): void {
  DEVICE[id]?.write(value);
}
