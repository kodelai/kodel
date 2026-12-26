import { type KodelPlugin, PluginError } from "@kodel-ai/plugin-api";
import type manifest from "./kodel-plugin.js";

export default {
  setup(host) {
    host.tools.handle("forecast", async ({ city, days }, ctx) => {
      const units: "metric" | "imperial" = ctx.options.units;
      const res = await fetch(
        `https://api.weather.example.com/v1/forecast?city=${encodeURIComponent(city)}&days=${days}&units=${units}`,
        { headers: { Authorization: `Bearer ${ctx.options.token}` }, signal: ctx.signal },
      );
      if (!res.ok)
        throw new PluginError("WEATHER_FAILED", `The weather service answered ${res.status}`);
      return await res.json();
    });
  },
} satisfies KodelPlugin<typeof manifest>;

// Checked by tsc only: what the types of kodel-plugin.d.ts refuse.
export const refused = {
  setup(host) {
    // @ts-expect-error no tool "forcast" in the manifest
    host.tools.handle("forcast", () => 1);
    host.tools.handle("forecast", (input, ctx) => {
      // @ts-expect-error days is a number
      const d: string = input.days;
      // @ts-expect-error no option "tokn"
      return [d, ctx.options.tokn];
    });
  },
} satisfies KodelPlugin<typeof manifest>;
