/**
 * The settings of this device that a manager may propose (TASK-9W9E): the window reads and applies them itself; the
 * node never sees them. Each one maps to what the window already keeps.
 */
import type { SettingValue } from "@kodel-ai/node-client";
import { usage } from "./usage";
import { readPrefs, writePrefs } from "./voice-settings-model";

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
  "app.telemetry.activity": {
    read: () => usage.appOn(),
    write: (value) => {
      // On the desktop with its own node the node's line of the same proposal is the one answer for both.
      if (usage.view?.single !== true) void usage.decideApp(value === true).catch(() => undefined);
    },
  },
};

/** What a setting of this device is now; `null` for one this window does not keep. */
export const readDeviceSetting = (id: string): SettingValue => DEVICE[id]?.read() ?? null;

/** Apply a setting of this device; one this window does not keep is passed over. */
export function writeDeviceSetting(id: string, value: SettingValue): void {
  DEVICE[id]?.write(value);
}
