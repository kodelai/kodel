/** The usage data of the desktop app (`docs/telemetry.md`): one answer for the app and the node of this computer. */
import type { SendResult, UsageView } from "@kodel-ai/node-client/telemetry";
import type { UsageHost } from "@kodel-ai/ui";
import { telemetryRelay } from "./bridge.ts";

const viewOf = (answer: { usage: UsageView }): UsageView => answer.usage;

export const USAGE_HOST: UsageHost = {
  status: () => telemetryRelay<{ usage: UsageView }>({ do: "status" }).then(viewOf),
  decide: (on) => telemetryRelay<{ usage: UsageView }>({ do: "decide", on }).then(viewOf),
  send: (batchId, events) =>
    telemetryRelay<{ result: SendResult }>({ do: "send", batch_id: batchId, events }).then(
      (answer) => answer.result,
    ),
};
